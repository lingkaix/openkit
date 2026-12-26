import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText, isRecord } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  canonicalWorkerLiveReport,
  findSupportedWorkerAdapterPair,
  HarnessCommandBodySchemas,
  HarnessCommandEnvelopeSchema,
  type HarnessOperation,
  HarnessResultEnvelopeReaderSchema,
  isHarnessResultBodyValid,
  parseHarnessResultBody,
  recognizedWorkerFeatures,
  WORKER_CONTROL_EVENT_APPEND_MAX_BYTES,
  WorkerCanonicalEventRecordReaderSchema,
  WorkerCanonicalTerminalEventDataReaderSchema,
  WorkerCapabilityCallSummaryReaderSchema,
  WorkerControlHeartbeatRequestReaderSchema,
  WorkerControlRequestEnvelopeReaderSchema,
  WorkerControlResponseEnvelopeSchema,
  WorkerControlSupplyRefreshAckBodyReaderSchema,
  type WorkerLineage,
  WorkerLineageSchema,
  WorkerSequenceSchema,
} from '@openkit/worker-protocol';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables } from '../auth/middleware.js';
import type { CoreApp } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { registerWorkerInferenceRoutes } from '../llm/gateway-routes.js';
import { OperationError } from '../operation-error.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { isRouteOn } from '../route-exposure.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  acceptWorkerControlRecordOffMain,
  type DurableWorkerControlSession,
  inspectWorkerControlSequenceOffMain,
  lookupWorkerControlSessionByTokenOffMain,
  type WorkerControlOperation,
  wasObservationReportedOffMain,
} from '../storage/worker-control-storage-ops.js';
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from './worker-contract-check.js';
import {
  hashWorkerRouteToken,
  observationOmissionAck,
  WorkerControlGateway,
  type WorkerControlRegistration,
  workerControlEventReceipt,
} from './worker-control-gateway.js';
import { isWorkerObservation, type WorkerObservationKeeper } from './worker-observations.js';

const WORKER_CONTROL_REQUEST_MAX_BYTES = 64 * 1024;

const HARNESS_POLL_SCHEMA = z
  .object({
    schemaVersion: z.literal(2),
    report: z.unknown(),
    harnesses: z
      .array(
        z
          .object({
            harnessInstanceId: z.string().min(1),
            nextSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            busy: z.boolean().optional(),
          })
          .strict()
      )
      .optional(),
  })
  .strict();

const WORKER_CONTROL_EVENT_APPEND_REQUEST_SCHEMA = z
  .object({
    lineage: WorkerLineageSchema,
    record: WorkerCanonicalEventRecordReaderSchema,
  })
  .strict();

const WORKER_CONTROL_ARTIFACT_NOTICE_REQUEST_SCHEMA = z
  .object({
    lineage: WorkerLineageSchema,
    sequence: WorkerSequenceSchema,
    artifact: z
      .object({
        title: z.string().min(1),
        path: z.string().min(1),
        mediaType: z.string().min(1).nullable().optional(),
        digest: z.string().min(1).nullable().optional(),
        collectionHint: z.string().min(1).nullable().optional(),
      })
      .strict(),
  })
  .strict();

/** Result returned by a Harness command execution. */
export interface BrokerHarnessResult {
  readonly disposition: 'succeeded' | 'refused' | 'unknown';
  readonly body: Readonly<Record<string, unknown>>;
}

/** Accepted final status delivered over `/worker-control/final-status`. */
export interface BrokerWorkerFinalStatus {
  readonly sequence: number;
  readonly status:
    | 'blocked'
    | 'cancelled'
    | 'completed'
    | 'degraded'
    | 'failed'
    | 'interrupted'
    | 'lost';
  readonly stopReason: string;
  readonly evidenceManifestDigests: Readonly<Record<string, string>>;
  readonly diagnostics?: Readonly<Record<string, string>> | undefined;
  readonly rawBody: Readonly<Record<string, unknown>>;
  readonly acceptedAt: string;
}

/** Input consumption report passed to the History owner before acknowledging `/events/append`. */
export interface BrokerInputConsumedReport {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly leaseId: string;
  readonly submissionId: string;
  readonly inputDigest: string;
}

/** How long one delivery of a result waits for its record. The Harness then sends it again. */
const RESULT_RECORD_MS = 5_000;

/** The Harness never got this command, so it had no effect. */
export class HarnessCommandUnsentError extends Error {}

/** The place of one command in the order of one Harness instance. */
export interface HarnessCommandPlace {
  readonly harnessInstanceId: string;
  readonly sequence: number;
}

/** One result as it arrived, with what identifies it. */
export interface ArrivedHarnessResult extends BrokerHarnessResult, HarnessCommandPlace {
  readonly operationId: string;
  /** SHA-256 of the canonical result envelope. The same result has the same one each time. */
  readonly fingerprint: string;
}

/**
 * Stores a result with its owner, and gives the fingerprint of the result that the owner now keeps
 * for this command: null when it keeps none, because this one contradicts what it knows. It throws
 * when nobody can tell yet. The same result can come again after that.
 */
export type RecordHarnessResult = (result: ArrivedHarnessResult) => Promise<string | null>;

interface PendingHarnessCommand {
  readonly operationId: string;
  readonly operation: HarnessOperation;
  /** Validated static body when caller passed a plain object (immediately dispatchable). */
  readonly staticBody?: Readonly<Record<string, unknown>> | undefined;
  /** Gives the body each time that the command is about to go out, or refuses to send it. */
  readonly bodyAt: (place: HarnessCommandPlace) => Promise<Readonly<Record<string, unknown>>>;
  /** Settles when the caller has its result or no longer waits for one. */
  readonly over: Promise<void>;
  /** Records the result. The Harness keeps its own copy until the owner has stored it. */
  readonly record?: RecordHarnessResult | undefined;
  /** The caller stopped waiting. The Harness may still work on it, and its answer keeps the order. */
  abandoned: boolean;
  resolve(result: BrokerHarnessResult): void;
  reject(error: Error): void;
}

type PreparationOutcome =
  | { readonly kind: 'ready'; readonly body: Readonly<Record<string, unknown>> }
  | { readonly kind: 'failed'; readonly refusal: { readonly cause: unknown } }
  | { readonly kind: 'abandoned' };

interface PreparationWaiter {
  /**
   * Receives a live decision while a poll is actively waiting.
   * Returns true when this poll claimed the outcome; decisions with no waiting poll are dropped.
   */
  deliver(
    session: LiveHarnessSession,
    command: PendingHarnessCommand,
    sequence: number,
    forLost: boolean,
    outcome: PreparationOutcome
  ): boolean;
}

interface InFlightPreparation {
  readonly command: PendingHarnessCommand;
  readonly sequence: number;
  readonly forLost: boolean;
  readonly waitingPolls: Set<PreparationWaiter>;
}

interface LiveHarnessSession {
  readonly harnessInstanceId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly requiredAdapterKind: string;
  readonly requiredFeatures: readonly string[];
  /** The number of the next command that the Harness gets. A command has none while it is queued. */
  nextSequence: number;
  /** Whether this Harness's adapter and feature requirements passed the Sandbox's live report. */
  compatibilityVerified: boolean;
  /** Optional features that the running adapter reports and that this release has qualified. */
  features: readonly string[];
  incompatibleError: WorkerReleaseIncompatibleError | null;
  readonly queue: PendingHarnessCommand[];
  inflight: {
    readonly command: PendingHarnessCommand;
    readonly envelope: z.infer<typeof HarnessCommandEnvelopeSchema>;
    /** The result that arrived. The Harness gets nothing else before its owner has stored it. */
    result?:
      | {
          readonly fingerprint: string;
          /** The attempt to store it that runs now. Each delivery of the result waits for the same one. */
          storing: Promise<string | null> | null;
        }
      | undefined;
  } | null;
  resultRefused: boolean;
  /** Per-session in-flight async command body preparation; never cached after settlement. */
  preparing: InFlightPreparation | null;
  readonly settledByOperationId: Map<string, { readonly fingerprint: string }>;
  readonly compatibleWaiters: Array<{
    resolve(): void;
    reject(error: Error): void;
  }>;
}

interface LiveSandboxHarnesses {
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sessions: Map<string, LiveHarnessSession>;
  readonly pollWaiters: Set<() => void>;
  pollCursor: number;
  canonicalReport: string | null;
  incompatibleError: WorkerReleaseIncompatibleError | null;
}

interface LiveControlSession {
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly controlTokenHash: string;
  readonly leaseId: string | null;
  readonly lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId: string | null;
  };
  finalStatus: BrokerWorkerFinalStatus | null;
  readonly finalStatusWaiters: Array<{
    resolve(status: BrokerWorkerFinalStatus): void;
    reject(error: Error): void;
  }>;
  readonly liveEventSequences: Map<number, string>;
  keepObservation: WorkerObservationKeeper | null;
}

/** Live Harness + Worker-Control + Worker-Inference broker mounted on the private NanoHost listener. */
export interface WorkerHarnessBroker {
  readonly gateway: WorkerControlGateway;
  registerHarness(input: {
    readonly harnessInstanceId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
    readonly requiredAdapterKind: string;
    readonly requiredFeatures?: readonly string[] | undefined;
  }): void;
  unregisterHarness(sandboxBindingRef: string, reason?: Error): void;
  /** Unregisters one Harness instance in a shared Sandbox without disturbing its siblings. */
  unregisterHarnessInstance(
    sandboxBindingRef: string,
    harnessInstanceId: string,
    reason?: Error
  ): void;
  waitForCompatiblePoll(
    sandboxBindingRef: string,
    signal?: AbortSignal,
    options?: { readonly harnessInstanceId?: string | undefined }
  ): Promise<void>;
  /** Whether the running adapter has this optional feature, in a version that this release supports. */
  hasFeature(sandboxBindingRef: string, feature: string, harnessInstanceId?: string): boolean;
  /**
   * Queues one command and answers with its result. It rejects with `HarnessCommandUnsentError` when
   * the Harness never got the command. After any other rejection the effect is unknown.
   *
   * A `body` function is asked when the command is about to go out, and again when it has to go out a
   * second time because the Harness reports that it did not arrive. If it throws, nothing is sent; the
   * reason is the `cause` of the rejection.
   */
  sendHarnessCommand<Op extends HarnessOperation>(
    sandboxBindingRef: string,
    operation: Op,
    body:
      | z.input<(typeof HarnessCommandBodySchemas)[Op]>
      | ((place: HarnessCommandPlace) => Promise<z.input<(typeof HarnessCommandBodySchemas)[Op]>>),
    signal?: AbortSignal,
    options?: {
      readonly harnessInstanceId?: string | undefined;
      readonly operationId?: string | undefined;
      /** Takes the command back while it is still queued. It changes nothing after that. */
      readonly whileQueued?: AbortSignal | undefined;
      /**
       * Records the result before the Harness is told that it may forget it, also when the caller no
       * longer waits. While this has not succeeded, the Harness sends the same result again and works
       * on nothing else. An instruction is not sent without it.
       */
      readonly record?: RecordHarnessResult | undefined;
    }
  ): Promise<BrokerHarnessResult>;
  /** Whether the Harness may still work on such a command, or has its result and may not forget it. */
  isWorkingOn(
    sandboxBindingRef: string,
    operation: HarnessOperation,
    harnessInstanceId?: string
  ): boolean;
  registerWorkerSession(
    environmentPackage: AgentEnvironmentPackage,
    sandboxBindingRef: string,
    options?: { readonly leaseId?: string | undefined }
  ): WorkerControlRegistration;
  unregisterWorkerSession(snapshotId: string, reason?: Error): void;
  waitForFinalStatus(snapshotId: string, signal?: AbortSignal): Promise<BrokerWorkerFinalStatus>;
  readFinalStatus(snapshotId: string): BrokerWorkerFinalStatus | null;
  /** One line for each live event that Core took: its sequence, a space and the digest of its record. */
  readLiveEventDigests(snapshotId: string): string;
  /** Whether the Host sent a request for the Sandbox in which this package runs now. */
  isFromSandboxOf(snapshotId: string, integrationBinding: string | undefined): boolean;
  mountRoutes(app: CoreApp): void;
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function constantTimeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function sameLineage(expected: LiveControlSession['lineage'], observed: WorkerLineage): boolean {
  return (
    observed.workspaceId === expected.workspaceId &&
    observed.threadId === expected.threadId &&
    observed.turnId === expected.turnId &&
    observed.launchId === expected.launchId &&
    observed.packageSnapshotId === expected.packageSnapshotId &&
    (expected.requestId === null || (observed.requestId ?? null) === expected.requestId)
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function acceptedControlBody(nextExpectedSequence: number) {
  return WorkerControlResponseEnvelopeSchema.parse({
    accepted: true,
    diagnostics: [],
    nextExpectedSequence,
    schemaVersion: 2,
  });
}

async function readBoundedJson(
  c: Context,
  maxBytes: number,
  label: string
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return {
      ok: false,
      response: c.json({ code: 'invalid_request', message: `Malformed ${label} body.` }, 400),
    };
  }
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    return {
      ok: false,
      response: c.json(
        { code: 'payload_too_large', message: `${label} exceeds its maximum size.` },
        413
      ),
    };
  }
  try {
    return { ok: true, data: JSON.parse(rawText) as unknown };
  } catch {
    return {
      ok: false,
      response: c.json({ code: 'invalid_request', message: `Malformed ${label} JSON.` }, 400),
    };
  }
}

/** Creates the live in-process Harness, Worker-Control, and Worker-Inference broker. */
export function createWorkerHarnessBroker(deps: {
  readonly dataRoot: string;
  readonly gateway: GatewayModule;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly readWorkerAdmission: (scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }) => Promise<SchedulerAdmissionAuthorityRecord | null>;
  /** Whether an earlier Core started this Sandbox and nobody ended it yet. A result names only the bridge. */
  readonly isLingeringSandboxBinding?: (
    sandboxBindingRef: string | null,
    integrationBindingRef: string
  ) => Promise<boolean>;
  readonly onRawOutputStop: (
    scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
    reason: 'budget_exhausted' | 'error'
  ) => Promise<void>;
  readonly onInputConsumed?: (report: BrokerInputConsumedReport) => Promise<void>;
  /** Gives the keeper of what one running Worker observes. Observations are refused without it. */
  readonly observationKeeper?: (
    scope: Pick<WorkerLineage, 'workspaceId' | 'turnId'>
  ) => WorkerObservationKeeper;
}): WorkerHarnessBroker {
  const sandboxesByBinding = new Map<string, LiveSandboxHarnesses>();
  const controlBySnapshotId = new Map<string, LiveControlSession>();
  const workerControlGateway = new WorkerControlGateway({
    resolveTokenBinding: async ({ lineage, sandboxBindingRef }) => {
      const live = controlBySnapshotId.get(lineage.packageSnapshotId);
      if (!live || live.finalStatus !== null || live.sandboxBindingRef !== sandboxBindingRef) {
        return { status: 'rejected', reason: 'attempt-not-live' };
      }
      const admission = await deps.readWorkerAdmission({
        workspaceId: lineage.workspaceId,
        threadId: lineage.threadId,
        turnId: lineage.turnId,
        launchId: lineage.launchId,
        packageSnapshotId: lineage.packageSnapshotId,
      });
      if (!admission) {
        return { status: 'rejected', reason: 'attempt-not-live' };
      }
      return { status: 'accepted' };
    },
  });

  const inferenceApp = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app: inferenceApp,
    coreDb: { dataRoot: deps.dataRoot },
    isOn: () => isRouteOn(deps, 'POST /inference/v1/responses'),
    llmGatewayDispatcher: deps.gateway.dispatcher,
    providerCredentialConfigured: deps.gateway.providerCredentialConfigured,
    providerSubscriptionAccountManager: deps.gateway.providerSubscriptionAccountManager,
    readWorkerAdmission: deps.readWorkerAdmission,
    resolveGatewayProvider: deps.gateway.resolveGatewayProvider,
    runtimeConfig: () => deps.runtimeConfig.current(),
    workerControlGateway,
    onRawOutputStop: deps.onRawOutputStop,
  });

  function findSandboxFromHeaders(
    integrationBinding: string | undefined,
    sandboxBinding: string | undefined
  ): LiveSandboxHarnesses | null {
    if (!integrationBinding || !sandboxBinding) return null;
    const sandbox = sandboxesByBinding.get(sandboxBinding);
    if (!sandbox || sandbox.sessions.size === 0) return null;
    if (!constantTimeHexEqual(sandbox.sandboxIntegrationBindingRef, integrationBinding)) {
      return null;
    }
    return sandbox;
  }

  /** The Host names only the bridge beside a result. Each Sandbox has its own bridge. */
  function findSandboxOfBridge(
    integrationBinding: string | undefined
  ): LiveSandboxHarnesses | null {
    if (!integrationBinding) return null;
    for (const sandbox of sandboxesByBinding.values())
      if (
        sandbox.sessions.size > 0 &&
        constantTimeHexEqual(sandbox.sandboxIntegrationBindingRef, integrationBinding)
      )
        return sandbox;
    return null;
  }

  function resolveSession(
    sandboxBindingRef: string,
    harnessInstanceId: string | undefined
  ):
    | { readonly ok: true; readonly session: LiveHarnessSession }
    | { readonly ok: false; readonly reason: 'missing' | 'ambiguous' } {
    const sandbox = sandboxesByBinding.get(sandboxBindingRef);
    if (!sandbox || sandbox.sessions.size === 0) return { ok: false, reason: 'missing' };
    if (harnessInstanceId !== undefined) {
      const session = sandbox.sessions.get(harnessInstanceId);
      return session ? { ok: true, session } : { ok: false, reason: 'missing' };
    }
    if (sandbox.sessions.size === 1) {
      const sole = sandbox.sessions.values().next().value;
      return sole ? { ok: true, session: sole } : { ok: false, reason: 'missing' };
    }
    return { ok: false, reason: 'ambiguous' };
  }

  function findControlSessionByToken(token: string): LiveControlSession | null {
    const tokenHash = hashWorkerRouteToken(token);
    for (const session of controlBySnapshotId.values()) {
      if (constantTimeHexEqual(session.controlTokenHash, tokenHash)) {
        return session;
      }
    }
    return null;
  }

  async function authenticateControlSession(c: Context): Promise<
    | {
        readonly ok: true;
        readonly mode: 'live';
        readonly session: LiveControlSession;
        readonly lineage: LiveControlSession['lineage'];
      }
    | {
        readonly ok: true;
        readonly mode: 'replay-only';
        readonly session: null;
        readonly lineage: DurableWorkerControlSession['lineage'];
      }
    | { readonly ok: false; readonly response: Response }
  > {
    const token = bearerToken(c.req.header('authorization'));
    if (!token) {
      return {
        ok: false,
        response: c.json(
          { code: 'unauthorized', message: 'Worker control token is required.' },
          401
        ),
      };
    }
    const live = findControlSessionByToken(token);
    if (live) {
      return { ok: true, mode: 'live', session: live, lineage: live.lineage };
    }
    const tokenHash = hashWorkerRouteToken(token);
    let durable: DurableWorkerControlSession | null;
    try {
      durable = await lookupWorkerControlSessionByTokenOffMain(deps.dataRoot, tokenHash);
    } catch (error) {
      if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
        durable = null;
      } else {
        return {
          ok: false,
          response: c.json(
            {
              code: 'worker_control_storage_unavailable',
              message: 'Worker control session storage is unavailable.',
            },
            503
          ),
        };
      }
    }
    if (!durable) {
      return {
        ok: false,
        response: c.json(
          { code: 'unauthorized', message: 'Worker control session is closed or unknown.' },
          401
        ),
      };
    }
    return { ok: true, mode: 'replay-only', session: null, lineage: durable.lineage };
  }

  async function persistWorkerControlRecord(
    c: Context,
    input: {
      readonly lineage: WorkerLineage;
      readonly operation: WorkerControlOperation;
      readonly sequence: number;
      readonly fingerprint: string;
      readonly recordKey: string;
      readonly recordJson: string;
      readonly acceptedAt: string;
      readonly replayOnly: boolean;
      readonly reconnectKeyHash?: string | undefined;
      readonly terminalEvent?:
        | { readonly fingerprint: string; readonly recordJson: string }
        | undefined;
    }
  ): Promise<
    | {
        readonly ok: true;
        readonly status: 'accepted' | 'replay';
        readonly nextExpectedSequence: number;
        readonly acceptedAt?: string | undefined;
        readonly isObservationOmitted?: boolean | undefined;
      }
    | { readonly ok: false; readonly response: Response }
  > {
    let result: Awaited<ReturnType<typeof acceptWorkerControlRecordOffMain>>;
    try {
      result = await acceptWorkerControlRecordOffMain(deps.dataRoot, input);
    } catch {
      return {
        ok: false,
        response: c.json(
          {
            code: 'worker_control_storage_unavailable',
            message: 'Worker control evidence could not be persisted.',
          },
          503
        ),
      };
    }
    if (result.status === 'accepted' || result.status === 'replay') {
      return {
        ok: true,
        status: result.status,
        nextExpectedSequence: result.nextExpectedSequence,
        ...(result.acceptedAt ? { acceptedAt: result.acceptedAt } : {}),
        ...(result.status === 'replay'
          ? { isObservationOmitted: result.isObservationOmitted }
          : {}),
      };
    }
    if (result.status === 'conflict') {
      return {
        ok: false,
        response: c.json(
          {
            code: result.code,
            message:
              result.code === 'final_status_conflict'
                ? 'Final status was already accepted.'
                : 'Worker control sequence conflict.',
          },
          409
        ),
      };
    }
    if (result.status === 'stale') {
      return {
        ok: false,
        response: c.json({ code: result.code, message: 'Worker control sequence is stale.' }, 409),
      };
    }
    if (result.status === 'reconnect_refused') {
      return {
        ok: false,
        response: c.json(
          {
            code: 'worker_control_reconnect_refused',
            message: 'Worker reconnect proof does not match the initial process key.',
          },
          403
        ),
      };
    }
    return {
      ok: false,
      response: c.json(
        { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
        403
      ),
    };
  }

  function notifyPollWaiters(sandbox: LiveSandboxHarnesses): void {
    for (const wake of [...sandbox.pollWaiters]) wake();
    sandbox.pollWaiters.clear();
  }

  /** Starts per-session async body preparation without caching settled decisions across polls. */
  function startPreparation(
    session: LiveHarnessSession,
    command: PendingHarnessCommand,
    sequence: number,
    forLost: boolean
  ): InFlightPreparation {
    const prep: InFlightPreparation = {
      command,
      sequence,
      forLost,
      waitingPolls: new Set(),
    };
    session.preparing = prep;
    const { harnessInstanceId } = session;
    void Promise.race([
      command.bodyAt({ harnessInstanceId, sequence }).then(
        (body) => ({ kind: 'ready' as const, body }),
        (cause) => ({ kind: 'failed' as const, refusal: { cause } })
      ),
      command.over.then(() => ({ kind: 'abandoned' as const })),
    ]).then((outcome) => {
      if (session.preparing === prep) session.preparing = null;
      const waiters = [...prep.waitingPolls];
      prep.waitingPolls.clear();
      for (const waiter of waiters) {
        if (waiter.deliver(session, command, sequence, forLost, outcome)) {
          break;
        }
      }
    });
    return prep;
  }

  function rejectHarness(session: LiveHarnessSession, error: Error): void {
    if (session.preparing) {
      session.preparing.waitingPolls.clear();
      session.preparing = null;
    }
    const waiters = session.compatibleWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
    const sent = session.inflight;
    session.inflight = null;
    sent?.command.reject(error);
    for (const command of session.queue.splice(0))
      command.reject(new HarnessCommandUnsentError(error.message, { cause: error }));
    const sandbox = sandboxesByBinding.get(session.sandboxBindingRef);
    if (sandbox) notifyPollWaiters(sandbox);
  }

  return {
    gateway: workerControlGateway,

    registerHarness(input) {
      let sandbox = sandboxesByBinding.get(input.sandboxBindingRef);
      if (
        sandbox &&
        !constantTimeHexEqual(
          sandbox.sandboxIntegrationBindingRef,
          input.sandboxIntegrationBindingRef
        )
      ) {
        if (sandbox.sessions.size > 0) {
          throw new Error('Sandbox integration binding mismatch for registered Sandbox.');
        }
        sandboxesByBinding.delete(input.sandboxBindingRef);
        sandbox = undefined;
      }
      if (!sandbox) {
        sandbox = {
          sandboxBindingRef: input.sandboxBindingRef,
          sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
          sessions: new Map(),
          pollWaiters: new Set(),
          pollCursor: 0,
          canonicalReport: null,
          incompatibleError: null,
        };
        sandboxesByBinding.set(input.sandboxBindingRef, sandbox);
      }
      const existing = sandbox.sessions.get(input.harnessInstanceId);
      if (existing) {
        rejectHarness(existing, new Error('Harness session replaced.'));
      }
      sandbox.sessions.set(input.harnessInstanceId, {
        harnessInstanceId: input.harnessInstanceId,
        sandboxBindingRef: input.sandboxBindingRef,
        sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
        requiredAdapterKind: input.requiredAdapterKind,
        requiredFeatures: [...(input.requiredFeatures ?? [])],
        nextSequence: 0,
        compatibilityVerified: false,
        features: [],
        incompatibleError: sandbox.incompatibleError,
        queue: [],
        inflight: null,
        resultRefused: false,
        preparing: null,
        settledByOperationId: new Map(),
        compatibleWaiters: [],
      });
    },

    unregisterHarness(sandboxBindingRef, reason) {
      const sandbox = sandboxesByBinding.get(sandboxBindingRef);
      if (!sandbox) return;
      sandboxesByBinding.delete(sandboxBindingRef);
      const error = reason ?? new Error('Harness session closed.');
      for (const session of sandbox.sessions.values()) {
        rejectHarness(session, error);
      }
      sandbox.sessions.clear();
      notifyPollWaiters(sandbox);
    },

    unregisterHarnessInstance(sandboxBindingRef, harnessInstanceId, reason) {
      const sandbox = sandboxesByBinding.get(sandboxBindingRef);
      if (!sandbox) return;
      const existing = sandbox.sessions.get(harnessInstanceId);
      if (!existing) return;
      sandbox.sessions.delete(harnessInstanceId);
      if (sandbox.sessions.size === 0) {
        sandboxesByBinding.delete(sandboxBindingRef);
      }
      rejectHarness(existing, reason ?? new Error('Harness session closed.'));
      notifyPollWaiters(sandbox);
    },

    waitForCompatiblePoll(sandboxBindingRef, signal, options) {
      const resolved = resolveSession(sandboxBindingRef, options?.harnessInstanceId);
      if (!resolved.ok) {
        return Promise.reject(
          new Error(
            resolved.reason === 'ambiguous'
              ? 'Multiple Harnesses are registered for this Sandbox; harnessInstanceId is required.'
              : 'Harness session is not registered.'
          )
        );
      }
      const { session } = resolved;
      if (session.incompatibleError) {
        return Promise.reject(session.incompatibleError);
      }
      if (session.compatibilityVerified) {
        return Promise.resolve();
      }
      if (signal?.aborted) {
        return Promise.reject(new Error('Aborted while waiting for Harness poll.'));
      }
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = session.compatibleWaiters.indexOf(entry);
          if (index >= 0) session.compatibleWaiters.splice(index, 1);
          reject(new Error('Aborted while waiting for Harness poll.'));
        };
        const entry = {
          resolve: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
          reject: (error: Error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(error);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        session.compatibleWaiters.push(entry);
      });
    },

    hasFeature(sandboxBindingRef, feature, harnessInstanceId) {
      const resolved = resolveSession(sandboxBindingRef, harnessInstanceId);
      return resolved.ok ? resolved.session.features.includes(feature) : false;
    },

    isWorkingOn(sandboxBindingRef, operation, harnessInstanceId) {
      const resolved = resolveSession(sandboxBindingRef, harnessInstanceId);
      return resolved.ok ? resolved.session.inflight?.command.operation === operation : false;
    },

    sendHarnessCommand(sandboxBindingRef, operation, body, signal, options = {}) {
      const resolved = resolveSession(sandboxBindingRef, options.harnessInstanceId);
      if (!resolved.ok) {
        return Promise.reject(
          new HarnessCommandUnsentError(
            resolved.reason === 'ambiguous'
              ? 'Multiple Harnesses are registered for this Sandbox; harnessInstanceId is required.'
              : 'Harness session is not registered.'
          )
        );
      }
      const { session } = resolved;
      if (session.incompatibleError) {
        return Promise.reject(session.incompatibleError);
      }
      if (session.resultRefused) {
        return Promise.reject(
          new HarnessCommandUnsentError(
            `Harness ${session.harnessInstanceId} is held after a refused result.`
          )
        );
      }
      const { whileQueued, record, operationId = randomBytes(32).toString('hex') } = options;
      if (signal?.aborted || whileQueued?.aborted) {
        return Promise.reject(
          new HarnessCommandUnsentError(`Aborted before sending Harness ${operation}.`)
        );
      }
      if (operation === 'turn.steer' && !record) {
        return Promise.reject(
          new HarnessCommandUnsentError('Nobody records what becomes of this instruction.')
        );
      }
      const parseBody = (value: unknown) =>
        HarnessCommandBodySchemas[operation].parse(value) as Readonly<Record<string, unknown>>;
      let staticBody: Readonly<Record<string, unknown>> | undefined;
      let bodyAt: PendingHarnessCommand['bodyAt'];
      if (typeof body === 'function') bodyAt = async (place) => parseBody(await body(place));
      else
        try {
          staticBody = parseBody(body);
          bodyAt = async () => staticBody!;
        } catch (error) {
          return Promise.reject(
            new HarnessCommandUnsentError(`Invalid Harness ${operation} command.`, { cause: error })
          );
        }
      const sandbox = sandboxesByBinding.get(sandboxBindingRef);
      return new Promise<BrokerHarnessResult>((resolve, reject) => {
        const takeBack = (): boolean => {
          const index = session.queue.indexOf(command);
          if (index < 0) return false;
          session.queue.splice(index, 1);
          if (session.preparing?.command === command) {
            session.preparing.waitingPolls.clear();
            session.preparing = null;
          }
          command.reject(
            new HarnessCommandUnsentError(`Harness ${operation} was taken back before it was sent.`)
          );
          if (sandbox) notifyPollWaiters(sandbox);
          return true;
        };
        const onAbort = () => {
          if (takeBack()) return;
          command.abandoned = true;
          command.reject(new Error(`Aborted while awaiting Harness ${operation}.`));
          if (sandbox) notifyPollWaiters(sandbox);
        };
        let markOver: () => void = () => {};
        const over = new Promise<void>((done) => {
          markOver = done;
        });
        const settled = () => {
          markOver();
          signal?.removeEventListener('abort', onAbort);
          whileQueued?.removeEventListener('abort', takeBack);
        };
        const command: PendingHarnessCommand = {
          operationId,
          operation,
          staticBody,
          bodyAt,
          over,
          record,
          abandoned: false,
          resolve: (result) => {
            settled();
            resolve(result);
          },
          reject: (error) => {
            settled();
            reject(error);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        whileQueued?.addEventListener('abort', takeBack, { once: true });
        session.queue.push(command);
        if (sandbox) notifyPollWaiters(sandbox);
      });
    },

    registerWorkerSession(environmentPackage, sandboxBindingRef, options) {
      const registration = workerControlGateway.registerSession(environmentPackage, {
        sandboxBindingRef,
      });
      controlBySnapshotId.set(environmentPackage.snapshotId, {
        snapshotId: environmentPackage.snapshotId,
        sandboxBindingRef,
        controlTokenHash: registration.workerControlTokenHash,
        leaseId: options?.leaseId ?? null,
        lineage: {
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          launchId: environmentPackage.scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
          requestId: environmentPackage.scope.requestId ?? null,
        },
        finalStatus: null,
        finalStatusWaiters: [],
        liveEventSequences: new Map(),
        keepObservation: null,
      });
      return registration;
    },

    unregisterWorkerSession(snapshotId, reason) {
      workerControlGateway.unregisterSession(snapshotId);
      const session = controlBySnapshotId.get(snapshotId);
      if (!session) return;
      controlBySnapshotId.delete(snapshotId);
      const waiters = session.finalStatusWaiters.splice(0);
      const error = reason ?? new Error('Worker session closed.');
      for (const waiter of waiters) waiter.reject(error);
    },

    waitForFinalStatus(snapshotId, signal) {
      const session = controlBySnapshotId.get(snapshotId);
      if (!session) {
        return Promise.reject(new Error('Worker session is not registered.'));
      }
      if (session.finalStatus) {
        return Promise.resolve(session.finalStatus);
      }
      if (signal?.aborted) {
        return Promise.reject(new Error('Aborted while awaiting Worker final status.'));
      }
      return new Promise<BrokerWorkerFinalStatus>((resolve, reject) => {
        const onAbort = () => {
          const index = session.finalStatusWaiters.indexOf(entry);
          if (index >= 0) session.finalStatusWaiters.splice(index, 1);
          reject(new Error('Aborted while awaiting Worker final status.'));
        };
        const entry = {
          resolve: (status: BrokerWorkerFinalStatus) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(status);
          },
          reject: (error: Error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(error);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        session.finalStatusWaiters.push(entry);
      });
    },

    readFinalStatus(snapshotId) {
      return controlBySnapshotId.get(snapshotId)?.finalStatus ?? null;
    },

    readLiveEventDigests(snapshotId) {
      const taken = controlBySnapshotId.get(snapshotId)?.liveEventSequences ?? new Map();
      return Array.from(taken, ([sequence, digest]) => `${sequence} ${digest}`).join('\n');
    },

    isFromSandboxOf: (snapshotId, integrationBinding) =>
      findSandboxFromHeaders(
        integrationBinding,
        controlBySnapshotId.get(snapshotId)?.sandboxBindingRef
      ) !== null,

    mountRoutes(app) {
      app.post('/worker-control/harness/poll', async (c) => {
        const integrationBinding = c.req.header('x-openkit-integration-binding');
        const sandboxBinding = c.req.header('x-openkit-sandbox-binding');
        const sandbox = findSandboxFromHeaders(integrationBinding, sandboxBinding);
        if (!sandbox) {
          if (
            integrationBinding &&
            sandboxBinding &&
            deps.isLingeringSandboxBinding &&
            (await deps
              .isLingeringSandboxBinding(sandboxBinding, integrationBinding)
              .catch(() => false))
          ) {
            return new Response(null, { status: 204 });
          }
          return c.json(
            { code: 'harness_unauthorized', message: 'Unknown or closed Harness binding.' },
            401
          );
        }
        const read = await readBoundedJson(c, WORKER_CONTROL_REQUEST_MAX_BYTES, 'Harness poll');
        if (!read.ok) return read.response;
        const parsed = HARNESS_POLL_SCHEMA.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Harness poll envelope.' },
            400
          );
        }
        try {
          const baseReport = requireCompatibleWorkerContract(
            parsed.data.report,
            sandbox.canonicalReport !== null
              ? { previousCanonicalReport: sandbox.canonicalReport }
              : undefined
          );
          sandbox.canonicalReport = canonicalWorkerLiveReport(baseReport);
        } catch (error) {
          const incompatible =
            error instanceof WorkerReleaseIncompatibleError
              ? error
              : new WorkerReleaseIncompatibleError();
          sandbox.incompatibleError = incompatible;
          for (const session of sandbox.sessions.values()) {
            session.incompatibleError = incompatible;
            rejectHarness(session, incompatible);
          }
          return c.json(
            { code: incompatible.code, message: incompatible.message },
            incompatible.status
          );
        }

        let firstIncompatible: WorkerReleaseIncompatibleError | null = null;
        let compatibleCount = 0;
        for (const session of sandbox.sessions.values()) {
          if (session.incompatibleError) {
            firstIncompatible ??= session.incompatibleError;
            continue;
          }
          if (session.compatibilityVerified) {
            compatibleCount += 1;
            continue;
          }
          try {
            const liveReport = requireCompatibleWorkerContract(parsed.data.report, {
              requiredAdapterKind: session.requiredAdapterKind,
              ...(session.requiredFeatures.length > 0
                ? { requiredFeatures: session.requiredFeatures }
                : {}),
            });
            session.compatibilityVerified = true;
            const adapter = liveReport.adapters.find(
              ({ kind }) => kind === session.requiredAdapterKind
            );
            const qualified =
              adapter && findSupportedWorkerAdapterPair(adapter.kind, adapter.nativeVersion);
            session.features = recognizedWorkerFeatures(adapter?.features ?? []).filter((feature) =>
              qualified?.features.includes(feature)
            );
            const waiters = session.compatibleWaiters.splice(0);
            for (const waiter of waiters) waiter.resolve();
            compatibleCount += 1;
          } catch (error) {
            const incompatible =
              error instanceof WorkerReleaseIncompatibleError
                ? error
                : new WorkerReleaseIncompatibleError();
            session.incompatibleError = incompatible;
            firstIncompatible ??= incompatible;
            rejectHarness(session, incompatible);
          }
        }
        if (compatibleCount === 0 && firstIncompatible) {
          return c.json(
            { code: firstIncompatible.code, message: firstIncompatible.message },
            firstIncompatible.status
          );
        }

        const harnesses = parsed.data.harnesses;
        const nothing = () => new Response(null, { status: 204 });
        const requestSignal = c.req.raw.signal;
        const watchedPreps = new Set<InFlightPreparation>();
        interface ClaimedReadyDecision {
          readonly session: LiveHarnessSession;
          readonly command: PendingHarnessCommand;
          readonly sequence: number;
          readonly forLost: boolean;
          readonly body: Readonly<Record<string, unknown>>;
        }
        const pollState: {
          claimedReady: ClaimedReadyDecision | null;
          wakeCurrentWait: (() => void) | null;
          closed: boolean;
        } = {
          claimedReady: null,
          wakeCurrentWait: null,
          closed: false,
        };
        const settledNonReady: Array<{
          readonly session: LiveHarnessSession;
          readonly command: PendingHarnessCommand;
          readonly forLost: boolean;
          readonly outcome: Exclude<PreparationOutcome, { readonly kind: 'ready' }>;
        }> = [];

        const detachAllPreps = () => {
          for (const prep of watchedPreps) prep.waitingPolls.delete(pollWaiter);
          watchedPreps.clear();
        };

        const pollWaiter: PreparationWaiter = {
          deliver(session, command, sequence, forLost, outcome) {
            if (pollState.closed || requestSignal.aborted) return false;
            if (outcome.kind === 'ready') {
              if (pollState.claimedReady !== null) return false;
              pollState.claimedReady = { session, command, sequence, forLost, body: outcome.body };
              detachAllPreps();
              const wake = pollState.wakeCurrentWait;
              pollState.wakeCurrentWait = null;
              wake?.();
              return true;
            }
            settledNonReady.push({ session, command, forLost, outcome });
            const wake = pollState.wakeCurrentWait;
            pollState.wakeCurrentWait = null;
            wake?.();
            return true;
          },
        };

        try {
          for (;;) {
            if (requestSignal.aborted) return nothing();

            while (settledNonReady.length > 0) {
              const item = settledNonReady.shift()!;
              if (sandbox.sessions.get(item.session.harnessInstanceId) !== item.session) continue;
              if (item.outcome.kind !== 'failed') continue;
              if (item.forLost) {
                if (item.session.inflight?.command === item.command && !item.command.abandoned) {
                  // It went out once already, so this is not a proof that it had no effect.
                  item.command.abandoned = true;
                  item.command.reject(
                    new Error(
                      `Harness ${item.command.operation} may not be sent again.`,
                      item.outcome.refusal
                    )
                  );
                }
              } else if (item.session.queue[0] === item.command) {
                item.session.queue.shift();
                item.command.reject(
                  new HarnessCommandUnsentError(
                    `Harness ${item.command.operation} was not sent.`,
                    item.outcome.refusal
                  )
                );
              }
            }

            if (pollState.claimedReady !== null) {
              const ready = pollState.claimedReady;
              pollState.claimedReady = null;
              const sessions = [...sandbox.sessions.values()];
              const { session, command, sequence, forLost, body } = ready;
              const sessionIndex = sessions.indexOf(session);
              if (
                sessionIndex >= 0 &&
                sandbox.sessions.get(session.harnessInstanceId) === session &&
                !session.incompatibleError &&
                !session.resultRefused &&
                !session.inflight?.result &&
                !command.abandoned
              ) {
                if (forLost) {
                  const lost = session.inflight;
                  if (lost && lost.command === command && lost.envelope.sequence === sequence) {
                    sandbox.pollCursor = (sessionIndex + 1) % sessions.length;
                    return c.json(lost.envelope, 200);
                  }
                } else if (session.queue[0] === command && session.nextSequence === sequence) {
                  session.queue.shift();
                  const envelope = HarnessCommandEnvelopeSchema.parse({
                    schemaVersion: 2,
                    harnessInstanceId: session.harnessInstanceId,
                    operationId: command.operationId,
                    sequence,
                    operation: command.operation,
                    body,
                  });
                  session.nextSequence = sequence + 1;
                  session.inflight = { command, envelope };
                  sandbox.pollCursor = (sessionIndex + 1) % sessions.length;
                  return c.json(envelope, 200);
                }
              }
            }

            const sessions = [...sandbox.sessions.values()];
            if (sessions.length === 0) return nothing();
            const start = sandbox.pollCursor % sessions.length;
            let hasStaleHarnessInventory = false;
            const dynamicCandidates: Array<{
              readonly session: LiveHarnessSession;
              readonly command: PendingHarnessCommand;
              readonly sequence: number;
              readonly forLost: boolean;
            }> = [];

            // Pass 1: dispatch any immediately ready static command and detect stale busy inventory.
            for (let offset = 0; offset < sessions.length; offset += 1) {
              const index = (start + offset) % sessions.length;
              const session = sessions[index]!;
              if (
                sandbox.sessions.get(session.harnessInstanceId) !== session ||
                session.incompatibleError ||
                session.resultRefused ||
                session.inflight?.result
              )
                continue;
              const advertised = harnesses?.find(
                (entry) => entry.harnessInstanceId === session.harnessInstanceId
              );
              // A Harness currently executing a command or retrying its result must not receive a
              // duplicate or successor command, while sibling Harnesses in the Sandbox proceed freely.
              if (advertised?.busy) {
                if (!session.inflight && session.queue.length > 0) {
                  hasStaleHarnessInventory = true;
                }
                continue;
              }
              // Each Harness works on one command at a time and reports the number that it expects next.
              const expects = (sequence: number): boolean =>
                harnesses !== undefined &&
                (advertised === undefined ? sequence === 0 : advertised.nextSequence === sequence);
              const lost = session.inflight;
              if (lost?.command.abandoned) {
                // Nobody waits for this command any more, so it never goes out again. A Harness that still
                // expects its number did not get it, and the next command takes the number: otherwise no
                // command, also no interrupt, could ever follow. A Harness that did get it after all refuses
                // the number or gives a result that Core refuses. A peer without numbers asks for more work
                // only after it is done with the last command.
                if (expects(lost.envelope.sequence)) session.nextSequence = lost.envelope.sequence;
                else if (harnesses !== undefined) continue;
                if (session.preparing?.command === lost.command) {
                  session.preparing.waitingPolls.clear();
                  session.preparing = null;
                }
                session.inflight = null;
              } else if (lost) {
                // A command that did not arrive goes out again exactly as it was, never as another one.
                if (!expects(lost.envelope.sequence)) continue;
                if (lost.command.staticBody !== undefined) {
                  if (!lost.command.abandoned) {
                    sandbox.pollCursor = (index + 1) % sessions.length;
                    return c.json(lost.envelope, 200);
                  }
                  continue;
                }
                dynamicCandidates.push({
                  session,
                  command: lost.command,
                  sequence: lost.envelope.sequence,
                  forLost: true,
                });
                continue;
              }
              const sequence = session.nextSequence;
              const command = session.queue[0];
              if (!command) continue;
              if (harnesses !== undefined && !expects(sequence)) {
                hasStaleHarnessInventory = true;
                continue;
              }
              if (command.staticBody !== undefined) {
                session.queue.shift();
                const envelope = HarnessCommandEnvelopeSchema.parse({
                  schemaVersion: 2,
                  harnessInstanceId: session.harnessInstanceId,
                  operationId: command.operationId,
                  sequence,
                  operation: command.operation,
                  body: command.staticBody,
                });
                session.nextSequence = sequence + 1;
                session.inflight = { command, envelope };
                sandbox.pollCursor = (index + 1) % sessions.length;
                return c.json(envelope, 200);
              }
              dynamicCandidates.push({ session, command, sequence, forLost: false });
            }

            if (
              hasStaleHarnessInventory ||
              dynamicCandidates.length === 0 ||
              requestSignal.aborted
            ) {
              return nothing();
            }

            // Pass 2: ask all eligible dynamic Harnesses concurrently and wait for the first ready
            // decision, an idle sibling command, or a stale-busy wake.
            for (const candidate of dynamicCandidates) {
              const { session, command, sequence, forLost } = candidate;
              const existing = session.preparing;
              const prep =
                existing &&
                existing.command === command &&
                existing.sequence === sequence &&
                existing.forLost === forLost
                  ? existing
                  : startPreparation(session, command, sequence, forLost);
              prep.waitingPolls.add(pollWaiter);
              watchedPreps.add(prep);
            }

            await new Promise<void>((resolve) => {
              const done = () => {
                pollState.wakeCurrentWait = null;
                requestSignal.removeEventListener('abort', onAbort);
                sandbox.pollWaiters.delete(done);
                resolve();
              };
              const onAbort = () => {
                pollState.closed = true;
                detachAllPreps();
                done();
              };
              pollState.wakeCurrentWait = done;
              sandbox.pollWaiters.add(done);
              requestSignal.addEventListener('abort', onAbort, { once: true });
            });
          }
        } finally {
          pollState.closed = true;
          detachAllPreps();
        }
      });

      app.post('/worker-control/harness/result', async (c) => {
        const integrationBinding = c.req.header('x-openkit-integration-binding');
        const sandbox = findSandboxOfBridge(integrationBinding);
        if (!sandbox) {
          // The Core that gave the command is gone, and nobody waits for its result. A refusal would end
          // the software of the Worker while Core still gets its answer from the Sandbox.
          if (
            integrationBinding &&
            (await deps.isLingeringSandboxBinding?.(null, integrationBinding).catch(() => false))
          )
            return new Response(null, { status: 204 });
          return c.json(
            { code: 'harness_unauthorized', message: 'Unknown or closed Harness binding.' },
            401
          );
        }
        const read = await readBoundedJson(c, WORKER_CONTROL_REQUEST_MAX_BYTES, 'Harness result');
        if (!read.ok) return read.response;
        const parsed = HarnessResultEnvelopeReaderSchema.safeParse(read.data);
        if (!parsed.success) {
          const harnessInstanceId =
            isRecord(read.data) && typeof read.data.harnessInstanceId === 'string'
              ? read.data.harnessInstanceId
              : null;
          const session = harnessInstanceId ? sandbox.sessions.get(harnessInstanceId) : undefined;
          if (session) {
            session.resultRefused = true;
            rejectHarness(
              session,
              new Error('Harness returned an invalid result envelope; command outcome is unknown.')
            );
          }
          return c.json(
            { code: 'invalid_request', message: 'Invalid Harness result envelope.' },
            400
          );
        }
        const data = parsed.data;
        const session = sandbox.sessions.get(data.harnessInstanceId);
        if (!session) {
          return c.json(
            { code: 'harness_conflict', message: 'Harness instance identity mismatch.' },
            409
          );
        }
        const fingerprint = sha256Hex(canonicalJsonText(data));
        const prior = session.settledByOperationId.get(data.operationId);
        if (prior) {
          if (prior.fingerprint === fingerprint) {
            return new Response(null, { status: 204 });
          }
          session.resultRefused = true;
          return c.json(
            { code: 'harness_conflict', message: 'Conflicting Harness result replay.' },
            409
          );
        }
        const inflight = session.inflight;
        if (
          !inflight ||
          inflight.command.operationId !== data.operationId ||
          inflight.envelope.sequence !== data.sequence
        ) {
          if (inflight && inflight.envelope.sequence === data.sequence) {
            session.resultRefused = true;
            rejectHarness(
              session,
              new Error(
                `Harness result for ${inflight.command.operation} did not match the active command; outcome is unknown.`
              )
            );
          }
          return c.json(
            { code: 'harness_conflict', message: 'Harness result does not match active command.' },
            409
          );
        }
        const { command } = inflight;
        if (!isHarnessResultBodyValid(command.operation, data)) {
          session.resultRefused = true;
          rejectHarness(
            session,
            new Error(
              `Harness returned an invalid result body for ${command.operation}; outcome is unknown.`
            )
          );
          return c.json({ code: 'invalid_request', message: 'Invalid Harness result body.' }, 400);
        }
        const parsedResultBody = parseHarnessResultBody(command.operation, data) as Readonly<
          Record<string, unknown>
        >;
        const result: BrokerHarnessResult = {
          disposition: data.disposition,
          body: parsedResultBody,
        };
        if (command.record) {
          inflight.result ??= { fingerprint, storing: null };
          const arrived = inflight.result;
          if (arrived.fingerprint !== fingerprint) {
            session.resultRefused = true;
            return c.json(
              { code: 'harness_conflict', message: 'Conflicting Harness result replay.' },
              409
            );
          }
          arrived.storing ??= command
            .record({
              ...result,
              fingerprint,
              operationId: data.operationId,
              harnessInstanceId: data.harnessInstanceId,
              sequence: data.sequence,
            })
            .catch((error) => {
              arrived.storing = null;
              throw error;
            });
          const waiting = new AbortController();
          // Undefined means that it is not stored yet: the attempt failed, or it still runs.
          const stored = await Promise.race([
            arrived.storing.catch(() => undefined),
            delay(RESULT_RECORD_MS, undefined, { signal: waiting.signal }).catch(() => undefined),
          ]);
          waiting.abort();
          if (stored !== undefined && stored !== fingerprint) {
            session.resultRefused = true;
            rejectHarness(
              session,
              new Error(`The result of Harness ${command.operation} was refused.`)
            );
            return c.json(
              { code: 'harness_conflict', message: 'Core knows another end of this command.' },
              409
            );
          }
          if (stored === undefined) {
            return c.json(
              {
                code: 'harness_result_not_recorded',
                message: 'Core has not recorded this result yet. Send it again.',
              },
              503
            );
          }
        }
        if (session.inflight === inflight) session.inflight = null;
        session.settledByOperationId.set(data.operationId, { fingerprint });
        command.resolve(result);
        notifyPollWaiters(sandbox);
        return new Response(null, { status: 204 });
      });

      app.post('/worker-control/heartbeat', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_REQUEST_MAX_BYTES,
          'Worker control heartbeat'
        );
        if (!read.ok) return read.response;
        const parsed = WorkerControlHeartbeatRequestReaderSchema.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control heartbeat.' },
            400
          );
        }
        const { reconnectKey, ...canonicalHeartbeat } = parsed.data;
        if (!sameLineage(auth.lineage, canonicalHeartbeat.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const reconnectKeyHash =
          reconnectKey !== undefined
            ? createHash('sha256')
                .update(Buffer.from(reconnectKey, 'base64url'))
                .digest('base64url')
            : undefined;
        const canonicalJson = canonicalJsonText(canonicalHeartbeat);
        const fingerprint = sha256Hex(canonicalJson);
        const persisted = await persistWorkerControlRecord(c, {
          lineage: canonicalHeartbeat.lineage,
          operation: 'heartbeat',
          sequence: canonicalHeartbeat.sequence,
          fingerprint,
          recordKey: String(canonicalHeartbeat.sequence),
          recordJson: canonicalJson,
          acceptedAt: new Date().toISOString(),
          replayOnly: auth.mode === 'replay-only' || auth.session.finalStatus !== null,
          ...(reconnectKeyHash !== undefined ? { reconnectKeyHash } : {}),
        });
        if (!persisted.ok) return persisted.response;
        return c.json(acceptedControlBody(persisted.nextExpectedSequence), 200);
      });

      app.post('/worker-control/events/append', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_EVENT_APPEND_MAX_BYTES,
          'Worker control event append'
        );
        if (!read.ok) return read.response;
        const parsed = WORKER_CONTROL_EVENT_APPEND_REQUEST_SCHEMA.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control event append payload.' },
            400
          );
        }
        const { lineage, record } = parsed.data;
        if (!sameLineage(auth.lineage, lineage) || !sameLineage(auth.lineage, record.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        if (record.event.type === 'turn.completed' || record.event.type === 'turn.failed') {
          return c.json(
            {
              code: 'invalid_request',
              message: 'Terminal events must be delivered through final-status.',
            },
            400
          );
        }
        const replayOnly = auth.mode === 'replay-only' || auth.session.finalStatus !== null;
        // The receipt describes restricted content and never holds it (A-STO-95).
        const receiptJson = canonicalJsonText(workerControlEventReceipt(record));
        const fingerprint = sha256Hex(receiptJson);
        const { event } = record;
        /**
         * Answers an event that is stored, the first time and each time that the Worker asks again
         * because it lost the answer. The run of this live session then knows the event too.
         */
        const answerStored = (nextExpectedSequence: number, isOmitted: boolean) => {
          // The Worker's transcript names the observation and never repeats its content.
          if (event.type !== 'observation.content.chunk')
            auth.session?.liveEventSequences.set(record.sequence, fingerprint);
          // The Turn keeps no more observations. The Worker stops sending them and goes on.
          return c.json(
            isOmitted
              ? observationOmissionAck(record.sequence)
              : acceptedControlBody(nextExpectedSequence),
            200
          );
        };
        let isObservationOmitted = false;
        if (event.type === 'input.consumed' || isWorkerObservation(event)) {
          let precheck: Awaited<ReturnType<typeof inspectWorkerControlSequenceOffMain>>;
          try {
            precheck = await inspectWorkerControlSequenceOffMain(deps.dataRoot, {
              lineage: record.lineage,
              operation: 'event_append',
              sequence: record.sequence,
              fingerprint,
              replayOnly,
            });
          } catch {
            return c.json(
              {
                code: 'worker_control_storage_unavailable',
                message: 'Worker control evidence storage is unavailable.',
              },
              503
            );
          }
          if (precheck.status === 'replay') {
            return answerStored(precheck.nextExpectedSequence, precheck.isObservationOmitted);
          }
          if (precheck.status === 'conflict') {
            return c.json(
              { code: precheck.code, message: 'Worker control sequence conflict.' },
              409
            );
          }
          if (precheck.status === 'stale') {
            return c.json(
              { code: precheck.code, message: 'Worker control sequence is stale.' },
              409
            );
          }
          if (precheck.status === 'lease_not_live') {
            return c.json(
              { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
              403
            );
          }
          const { session, lineage: live } = auth;
          const unavailable = (what: string) =>
            c.json(
              {
                code: 'worker_control_storage_unavailable',
                message: `Worker ${what} could not be persisted.`,
              },
              503
            );
          const what = isWorkerObservation(event) ? 'observation' : 'input confirmation';
          try {
            if (isWorkerObservation(event)) {
              if (!session || !deps.observationKeeper) return unavailable(what);
              session.keepObservation ??= deps.observationKeeper(live);
              const intake = await session.keepObservation(event);
              // Core counts one receipt for each row, so a second report of the same is no repeat.
              if (
                intake === 'known' &&
                (await wasObservationReportedOffMain(deps.dataRoot, {
                  lineage: record.lineage,
                  sequence: record.sequence,
                  observationId: event.data.observationId,
                  part: event.type === 'observation.content.chunk' ? event.data.chunkIndex : null,
                }))
              )
                return c.json(
                  {
                    code: 'worker_observation_reported_twice',
                    message: 'The Worker reported this observation under another sequence.',
                  },
                  409
                );
              isObservationOmitted = intake === 'full' || intake === 'ended';
            } else {
              if (!deps.onInputConsumed || !session?.leaseId) return unavailable(what);
              await deps.onInputConsumed({
                workspaceId: live.workspaceId,
                threadId: live.threadId,
                turnId: live.turnId,
                launchId: live.launchId,
                leaseId: session.leaseId,
                submissionId: event.data.submissionId,
                inputDigest: event.data.inputDigest,
              });
            }
          } catch (error) {
            if (error instanceof OperationError) {
              return c.json(
                { code: error.code, message: error.message },
                error.status as 400 | 403 | 409 | 500 | 503
              );
            }
            return unavailable(what);
          }
        }
        const persisted = await persistWorkerControlRecord(c, {
          lineage: record.lineage,
          operation: 'event_append',
          sequence: record.sequence,
          fingerprint,
          recordKey: String(record.sequence),
          // The answer is part of the receipt, so a repeat after any cut gets the same one.
          recordJson: isObservationOmitted
            ? canonicalJsonText({
                ...(workerControlEventReceipt(record) as object),
                observationOmitted: true,
              })
            : receiptJson,
          acceptedAt: new Date().toISOString(),
          replayOnly,
        });
        if (!persisted.ok) return persisted.response;
        return answerStored(
          persisted.nextExpectedSequence,
          persisted.isObservationOmitted ?? isObservationOmitted
        );
      });

      app.post('/worker-control/final-status', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_REQUEST_MAX_BYTES,
          'Worker control final-status'
        );
        if (!read.ok) return read.response;
        const envelopeParsed = WorkerControlRequestEnvelopeReaderSchema.safeParse(read.data);
        if (!envelopeParsed.success || envelopeParsed.data.operation !== 'final_status') {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control final-status envelope.' },
            400
          );
        }
        const envelope = envelopeParsed.data;
        if (!sameLineage(auth.lineage, envelope.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const finalParsed = WorkerCanonicalTerminalEventDataReaderSchema.safeParse(envelope.body);
        if (!finalParsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker final status body.' },
            400
          );
        }
        const terminalRecord = buildWorkerCanonicalTerminalEventRecord({
          data: finalParsed.data,
          lineage: envelope.lineage,
          sequence: envelope.sequence,
        });
        const canonicalTerminal = canonicalJsonText(terminalRecord);
        const eventFingerprint = sha256Hex(canonicalTerminal);
        const finalFingerprint = sha256Hex(
          canonicalJsonText({
            ...finalParsed.data,
            lineage: envelope.lineage,
            sequence: envelope.sequence,
          })
        );
        const acceptedAt = new Date().toISOString();
        const persisted = await persistWorkerControlRecord(c, {
          lineage: envelope.lineage,
          operation: 'final_status',
          sequence: envelope.sequence,
          fingerprint: finalFingerprint,
          recordKey: 'final',
          recordJson: canonicalJsonText({
            ...finalParsed.data,
            sequence: envelope.sequence,
            acceptedAt,
          }),
          acceptedAt,
          replayOnly: auth.mode === 'replay-only' || auth.session.finalStatus !== null,
          terminalEvent: {
            fingerprint: eventFingerprint,
            recordJson: canonicalTerminal,
          },
        });
        if (!persisted.ok) return persisted.response;
        // Reconcile committed final-status onto the SAME still-live run on both initial acceptance
        // and replay (e.g., when storage committed before the return to the broker was lost; A1),
        // preserving the original stored acceptance timestamp and waking live waiters once.
        // Replaced/fenced sessions authenticate as mode === 'replay-only' (session === null) and never wake a runner.
        if (
          auth.mode === 'live' &&
          auth.session !== null &&
          auth.session.finalStatus === null &&
          (persisted.status === 'accepted' || persisted.status === 'replay')
        ) {
          const finalStatus: BrokerWorkerFinalStatus = {
            sequence: envelope.sequence,
            status: finalParsed.data.status,
            stopReason: finalParsed.data.stopReason,
            evidenceManifestDigests: finalParsed.data.evidenceManifestDigests,
            ...(finalParsed.data.diagnostics ? { diagnostics: finalParsed.data.diagnostics } : {}),
            rawBody: finalParsed.data,
            acceptedAt: persisted.acceptedAt ?? acceptedAt,
          };
          auth.session.finalStatus = finalStatus;
          auth.session.liveEventSequences.set(envelope.sequence, eventFingerprint);
          const waiters = auth.session.finalStatusWaiters.splice(0);
          for (const waiter of waiters) waiter.resolve(finalStatus);
        }
        return c.json(acceptedControlBody(persisted.nextExpectedSequence), 200);
      });

      app.post('/worker-control/artifacts', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_REQUEST_MAX_BYTES,
          'Worker control artifact notice'
        );
        if (!read.ok) return read.response;
        const parsed = WORKER_CONTROL_ARTIFACT_NOTICE_REQUEST_SCHEMA.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control artifact notice.' },
            400
          );
        }
        if (!sameLineage(auth.lineage, parsed.data.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const canonicalJson = canonicalJsonText(parsed.data);
        const persisted = await persistWorkerControlRecord(c, {
          lineage: parsed.data.lineage,
          operation: 'artifact_notice',
          sequence: parsed.data.sequence,
          fingerprint: sha256Hex(canonicalJson),
          recordKey: String(parsed.data.sequence),
          recordJson: canonicalJson,
          acceptedAt: new Date().toISOString(),
          replayOnly: auth.mode === 'replay-only' || auth.session.finalStatus !== null,
        });
        if (!persisted.ok) return persisted.response;
        return c.json(acceptedControlBody(persisted.nextExpectedSequence), 200);
      });

      app.post('/worker-control/capability-summaries', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_REQUEST_MAX_BYTES,
          'Worker control capability summary'
        );
        if (!read.ok) return read.response;
        const parsed = WorkerCapabilityCallSummaryReaderSchema.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control capability summary.' },
            400
          );
        }
        if (!sameLineage(auth.lineage, parsed.data.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const canonicalJson = canonicalJsonText(parsed.data);
        const persisted = await persistWorkerControlRecord(c, {
          lineage: parsed.data.lineage,
          operation: 'capability_summary',
          sequence: parsed.data.sequence,
          fingerprint: sha256Hex(canonicalJson),
          recordKey: String(parsed.data.sequence),
          recordJson: canonicalJson,
          acceptedAt: new Date().toISOString(),
          replayOnly: auth.mode === 'replay-only' || auth.session.finalStatus !== null,
        });
        if (!persisted.ok) return persisted.response;
        return c.json(acceptedControlBody(persisted.nextExpectedSequence), 200);
      });

      app.post('/worker-control/supply-refresh-ack', async (c) => {
        const auth = await authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const read = await readBoundedJson(
          c,
          WORKER_CONTROL_REQUEST_MAX_BYTES,
          'Worker control supply-refresh-ack'
        );
        if (!read.ok) return read.response;
        const envelopeParsed = WorkerControlRequestEnvelopeReaderSchema.safeParse(read.data);
        if (!envelopeParsed.success || envelopeParsed.data.operation !== 'supply_refresh_ack') {
          return c.json(
            {
              code: 'invalid_request',
              message: 'Invalid Worker control supply-refresh-ack envelope.',
            },
            400
          );
        }
        if (!sameLineage(auth.lineage, envelopeParsed.data.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const bodyParsed = WorkerControlSupplyRefreshAckBodyReaderSchema.safeParse(
          envelopeParsed.data.body
        );
        if (!bodyParsed.success) {
          return c.json(
            {
              code: 'invalid_request',
              message: 'Invalid Worker control supply-refresh-ack body.',
            },
            400
          );
        }
        const canonicalJson = canonicalJsonText({ ...envelopeParsed.data, body: bodyParsed.data });
        const persisted = await persistWorkerControlRecord(c, {
          lineage: envelopeParsed.data.lineage,
          operation: 'supply_refresh_ack',
          sequence: envelopeParsed.data.sequence,
          fingerprint: sha256Hex(canonicalJson),
          recordKey: String(envelopeParsed.data.sequence),
          recordJson: canonicalJson,
          acceptedAt: new Date().toISOString(),
          replayOnly: auth.mode === 'replay-only' || auth.session.finalStatus !== null,
        });
        if (!persisted.ok) return persisted.response;
        return c.json(acceptedControlBody(persisted.nextExpectedSequence), 200);
      });

      for (const endpoint of ['chat/completions', 'responses'] as const) {
        app.post(`/inference/v1/${endpoint}`, async (c) => {
          const originalUrl = new URL(c.req.raw.url);
          originalUrl.pathname = `/api/worker-inference/v1/${endpoint}`;
          const forwarded = new Request(originalUrl.toString(), {
            method: c.req.raw.method,
            headers: c.req.raw.headers,
            body: c.req.raw.body,
            // @ts-expect-error duplex is required by Node fetch when forwarding a body stream.
            duplex: 'half',
            signal: c.req.raw.signal,
          });
          return inferenceApp.fetch(forwarded);
        });
      }
    },
  };
}
