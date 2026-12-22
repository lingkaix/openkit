import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  canonicalWorkerLiveReport,
  HarnessCommandBodySchemas,
  HarnessCommandEnvelopeSchema,
  type HarnessOperation,
  HarnessResultEnvelopeReaderSchema,
  isHarnessResultBodyValid,
  parseHarnessResultBody,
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
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from './worker-contract-check.js';
import {
  hashWorkerRouteToken,
  WorkerControlGateway,
  type WorkerControlRegistration,
  workerControlEventReceipt,
} from './worker-control-gateway.js';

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
  readonly leaseId: string;
  readonly submissionId: string;
  readonly inputDigest: string;
}

interface PendingHarnessCommand {
  readonly operationId: string;
  readonly sequence: number;
  readonly operation: HarnessOperation;
  readonly envelope: z.infer<typeof HarnessCommandEnvelopeSchema>;
  resolve(result: BrokerHarnessResult): void;
  reject(error: Error): void;
}

interface LiveHarnessSession {
  readonly harnessInstanceId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly requiredAdapterKind: string;
  readonly requiredFeatures: readonly string[];
  nextSequence: number;
  canonicalReport: string | null;
  incompatibleError: WorkerReleaseIncompatibleError | null;
  readonly queue: PendingHarnessCommand[];
  inflight: PendingHarnessCommand | null;
  readonly settledByOperationId: Map<string, { readonly fingerprint: string }>;
  readonly compatibleWaiters: Array<{
    resolve(): void;
    reject(error: Error): void;
  }>;
}

interface SequenceChannel {
  nextExpectedSequence: number;
  readonly fingerprints: Map<number, string>;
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
  readonly heartbeat: SequenceChannel & { processKeyHash: string | null };
  readonly events: SequenceChannel;
  readonly artifacts: SequenceChannel;
  readonly capabilitySummaries: SequenceChannel;
  readonly supplyRefreshAck: SequenceChannel;
  finalStatus: BrokerWorkerFinalStatus | null;
  readonly finalStatusWaiters: Array<{
    resolve(status: BrokerWorkerFinalStatus): void;
    reject(error: Error): void;
  }>;
  readonly liveEventSequences: Map<number, string>;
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
  waitForCompatiblePoll(sandboxBindingRef: string, signal?: AbortSignal): Promise<void>;
  sendHarnessCommand<Op extends HarnessOperation>(
    sandboxBindingRef: string,
    operation: Op,
    body: z.input<(typeof HarnessCommandBodySchemas)[Op]>,
    signal?: AbortSignal
  ): Promise<BrokerHarnessResult>;
  registerWorkerSession(
    environmentPackage: AgentEnvironmentPackage,
    sandboxBindingRef: string,
    options?: { readonly leaseId?: string | undefined }
  ): WorkerControlRegistration;
  unregisterWorkerSession(snapshotId: string, reason?: Error): void;
  waitForFinalStatus(snapshotId: string, signal?: AbortSignal): Promise<BrokerWorkerFinalStatus>;
  readFinalStatus(snapshotId: string): BrokerWorkerFinalStatus | null;
  readLiveEventFingerprints(snapshotId: string): ReadonlyMap<number, string>;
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

function createSequenceChannel(): SequenceChannel {
  return {
    nextExpectedSequence: 0,
    fingerprints: new Map(),
  };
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
  readonly isLingeringSandboxBinding?: (
    sandboxBindingRef: string,
    integrationBindingRef: string
  ) => Promise<boolean>;
  readonly onRawOutputStop: (
    scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
    reason: 'budget_exhausted' | 'error'
  ) => Promise<void>;
  readonly onInputConsumed?: (report: BrokerInputConsumedReport) => Promise<void>;
}): WorkerHarnessBroker {
  const harnessesByBinding = new Map<string, LiveHarnessSession>();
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
    llmGatewayDispatcher: deps.gateway.dispatcher,
    providerCredentialConfigured: deps.gateway.providerCredentialConfigured,
    providerSubscriptionAccountManager: deps.gateway.providerSubscriptionAccountManager,
    readWorkerAdmission: deps.readWorkerAdmission,
    resolveGatewayProvider: deps.gateway.resolveGatewayProvider,
    runtimeConfig: () => deps.runtimeConfig.current(),
    workerControlGateway,
    onRawOutputStop: deps.onRawOutputStop,
  });

  function findHarnessFromHeaders(
    integrationBinding: string | undefined,
    sandboxBinding: string | undefined
  ): LiveHarnessSession | null {
    if (!integrationBinding || !sandboxBinding) return null;
    const session = harnessesByBinding.get(sandboxBinding);
    if (!session) return null;
    if (!constantTimeHexEqual(session.sandboxIntegrationBindingRef, integrationBinding)) {
      return null;
    }
    return session;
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

  function authenticateControlSession(
    c: Context
  ):
    | { readonly ok: true; readonly session: LiveControlSession }
    | { readonly ok: false; readonly response: Response } {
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
    const session = findControlSessionByToken(token);
    if (!session) {
      return {
        ok: false,
        response: c.json(
          { code: 'unauthorized', message: 'Worker control session is closed or unknown.' },
          401
        ),
      };
    }
    return { ok: true, session };
  }

  function checkSequenceChannel(
    c: Context,
    channel: SequenceChannel,
    sequence: number,
    fingerprint: string
  ):
    | { readonly state: 'fresh' }
    | { readonly state: 'replay'; readonly response: Response }
    | { readonly state: 'rejected'; readonly response: Response } {
    const existingFingerprint = channel.fingerprints.get(sequence);
    if (existingFingerprint !== undefined) {
      if (existingFingerprint !== fingerprint) {
        return {
          state: 'rejected',
          response: c.json(
            { code: 'sequence_conflict', message: 'Worker control sequence conflict.' },
            409
          ),
        };
      }
      return {
        state: 'replay',
        response: c.json(acceptedControlBody(channel.nextExpectedSequence), 200),
      };
    }
    if (sequence < channel.nextExpectedSequence) {
      return {
        state: 'rejected',
        response: c.json(
          { code: 'worker_control_sequence_stale', message: 'Worker control sequence is stale.' },
          409
        ),
      };
    }
    return { state: 'fresh' };
  }

  function commitSequenceChannel(
    channel: SequenceChannel,
    sequence: number,
    fingerprint: string
  ): number {
    channel.fingerprints.set(sequence, fingerprint);
    channel.nextExpectedSequence = Math.max(channel.nextExpectedSequence, sequence + 1);
    return channel.nextExpectedSequence;
  }

  function rejectHarness(session: LiveHarnessSession, error: Error): void {
    const waiters = session.compatibleWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
    if (session.inflight) {
      const cmd = session.inflight;
      session.inflight = null;
      cmd.reject(error);
    }
    const queued = session.queue.splice(0);
    for (const cmd of queued) cmd.reject(error);
  }

  return {
    gateway: workerControlGateway,

    registerHarness(input) {
      const existing = harnessesByBinding.get(input.sandboxBindingRef);
      if (existing) {
        rejectHarness(existing, new Error('Harness session replaced.'));
      }
      harnessesByBinding.set(input.sandboxBindingRef, {
        harnessInstanceId: input.harnessInstanceId,
        sandboxBindingRef: input.sandboxBindingRef,
        sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
        requiredAdapterKind: input.requiredAdapterKind,
        requiredFeatures: [...(input.requiredFeatures ?? [])],
        nextSequence: 0,
        canonicalReport: null,
        incompatibleError: null,
        queue: [],
        inflight: null,
        settledByOperationId: new Map(),
        compatibleWaiters: [],
      });
    },

    unregisterHarness(sandboxBindingRef, reason) {
      const existing = harnessesByBinding.get(sandboxBindingRef);
      if (!existing) return;
      harnessesByBinding.delete(sandboxBindingRef);
      rejectHarness(existing, reason ?? new Error('Harness session closed.'));
    },

    waitForCompatiblePoll(sandboxBindingRef, signal) {
      const session = harnessesByBinding.get(sandboxBindingRef);
      if (!session) {
        return Promise.reject(new Error('Harness session is not registered.'));
      }
      if (session.incompatibleError) {
        return Promise.reject(session.incompatibleError);
      }
      if (session.canonicalReport !== null) {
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

    sendHarnessCommand(sandboxBindingRef, operation, body, signal) {
      const session = harnessesByBinding.get(sandboxBindingRef);
      if (!session) {
        return Promise.reject(new Error('Harness session is not registered.'));
      }
      if (session.incompatibleError) {
        return Promise.reject(session.incompatibleError);
      }
      if (signal?.aborted) {
        return Promise.reject(new Error(`Aborted before sending Harness ${operation}.`));
      }
      let parsedBody: Readonly<Record<string, unknown>>;
      let envelope: z.infer<typeof HarnessCommandEnvelopeSchema>;
      const operationId = randomBytes(32).toString('hex');
      const sequence = session.nextSequence;
      try {
        parsedBody = HarnessCommandBodySchemas[operation].parse(body) as Readonly<
          Record<string, unknown>
        >;
        envelope = HarnessCommandEnvelopeSchema.parse({
          schemaVersion: 2,
          harnessInstanceId: session.harnessInstanceId,
          operationId,
          sequence,
          operation,
          body: parsedBody,
        });
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(`Invalid Harness ${operation} command.`)
        );
      }
      session.nextSequence = sequence + 1;
      return new Promise<BrokerHarnessResult>((resolve, reject) => {
        const onAbort = () => {
          const index = session.queue.indexOf(command);
          if (index >= 0) session.queue.splice(index, 1);
          if (session.inflight === command) session.inflight = null;
          reject(new Error(`Aborted while awaiting Harness ${operation}.`));
        };
        const command: PendingHarnessCommand = {
          operationId,
          sequence,
          operation,
          envelope,
          resolve: (result) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(result);
          },
          reject: (error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(error);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        session.queue.push(command);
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
        heartbeat: { ...createSequenceChannel(), processKeyHash: null },
        events: createSequenceChannel(),
        artifacts: createSequenceChannel(),
        capabilitySummaries: createSequenceChannel(),
        supplyRefreshAck: createSequenceChannel(),
        finalStatus: null,
        finalStatusWaiters: [],
        liveEventSequences: new Map(),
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

    readLiveEventFingerprints(snapshotId) {
      return new Map(controlBySnapshotId.get(snapshotId)?.liveEventSequences ?? []);
    },

    mountRoutes(app) {
      app.post('/worker-control/harness/poll', async (c) => {
        const integrationBinding = c.req.header('x-openkit-integration-binding');
        const sandboxBinding = c.req.header('x-openkit-sandbox-binding');
        const session = findHarnessFromHeaders(integrationBinding, sandboxBinding);
        if (!session) {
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
          const liveReport = requireCompatibleWorkerContract(parsed.data.report, {
            requiredAdapterKind: session.requiredAdapterKind,
            ...(session.requiredFeatures.length > 0
              ? { requiredFeatures: session.requiredFeatures }
              : {}),
            ...(session.canonicalReport !== null
              ? { previousCanonicalReport: session.canonicalReport }
              : {}),
          });
          session.canonicalReport = canonicalWorkerLiveReport(liveReport);
          const waiters = session.compatibleWaiters.splice(0);
          for (const waiter of waiters) waiter.resolve();
        } catch (error) {
          const incompatible =
            error instanceof WorkerReleaseIncompatibleError
              ? error
              : new WorkerReleaseIncompatibleError();
          session.incompatibleError = incompatible;
          rejectHarness(session, incompatible);
          return c.json(
            { code: incompatible.code, message: incompatible.message },
            incompatible.status
          );
        }

        if (session.inflight || session.queue.length === 0) {
          return new Response(null, { status: 204 });
        }
        const next = session.queue.shift()!;
        session.inflight = next;
        return c.json(next.envelope, 200);
      });

      app.post('/worker-control/harness/result', async (c) => {
        const session = findHarnessFromHeaders(
          c.req.header('x-openkit-integration-binding'),
          c.req.header('x-openkit-sandbox-binding')
        );
        if (!session) {
          return c.json(
            { code: 'harness_unauthorized', message: 'Unknown or closed Harness binding.' },
            401
          );
        }
        const read = await readBoundedJson(c, WORKER_CONTROL_REQUEST_MAX_BYTES, 'Harness result');
        if (!read.ok) return read.response;
        const parsed = HarnessResultEnvelopeReaderSchema.safeParse(read.data);
        if (!parsed.success) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Harness result envelope.' },
            400
          );
        }
        const data = parsed.data;
        if (data.harnessInstanceId !== session.harnessInstanceId) {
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
          return c.json(
            { code: 'harness_conflict', message: 'Conflicting Harness result replay.' },
            409
          );
        }
        const inflight = session.inflight;
        if (
          !inflight ||
          inflight.operationId !== data.operationId ||
          inflight.sequence !== data.sequence
        ) {
          return c.json(
            { code: 'harness_conflict', message: 'Harness result does not match active command.' },
            409
          );
        }
        if (!isHarnessResultBodyValid(inflight.operation, data)) {
          return c.json({ code: 'invalid_request', message: 'Invalid Harness result body.' }, 400);
        }
        const parsedResultBody = parseHarnessResultBody(inflight.operation, data) as Readonly<
          Record<string, unknown>
        >;
        session.inflight = null;
        session.settledByOperationId.set(data.operationId, { fingerprint });
        inflight.resolve({ disposition: data.disposition, body: parsedResultBody });
        return new Response(null, { status: 204 });
      });

      app.post('/worker-control/heartbeat', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (!sameLineage(session.lineage, canonicalHeartbeat.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        if (reconnectKey !== undefined) {
          const observedHash = createHash('sha256')
            .update(Buffer.from(reconnectKey, 'base64url'))
            .digest('base64url');
          if (
            !session.heartbeat.processKeyHash ||
            !constantTimeHexEqual(session.heartbeat.processKeyHash, observedHash)
          ) {
            return c.json(
              {
                code: 'worker_control_reconnect_refused',
                message: 'Worker reconnect proof does not match the initial process key.',
              },
              403
            );
          }
        }
        const fingerprint = sha256Hex(canonicalJsonText(canonicalHeartbeat));
        const check = checkSequenceChannel(
          c,
          session.heartbeat,
          canonicalHeartbeat.sequence,
          fingerprint
        );
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
            403
          );
        }
        if (canonicalHeartbeat.sequence === 0 && canonicalHeartbeat.body.processKeyHash) {
          session.heartbeat.processKeyHash = canonicalHeartbeat.body.processKeyHash;
        }
        const nextExpected = commitSequenceChannel(
          session.heartbeat,
          canonicalHeartbeat.sequence,
          fingerprint
        );
        return c.json(acceptedControlBody(nextExpected), 200);
      });

      app.post('/worker-control/events/append', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (
          !sameLineage(session.lineage, lineage) ||
          !sameLineage(session.lineage, record.lineage)
        ) {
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
        const fingerprint = sha256Hex(canonicalJsonText(workerControlEventReceipt(record)));
        const check = checkSequenceChannel(c, session.events, record.sequence, fingerprint);
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
            403
          );
        }
        if (record.event.type === 'input.consumed') {
          if (!deps.onInputConsumed || !session.leaseId) {
            return c.json(
              {
                code: 'worker_control_storage_unavailable',
                message: 'Worker input confirmation handler is unavailable.',
              },
              503
            );
          }
          try {
            await deps.onInputConsumed({
              workspaceId: session.lineage.workspaceId,
              threadId: session.lineage.threadId,
              turnId: session.lineage.turnId,
              leaseId: session.leaseId,
              submissionId: record.event.data.submissionId,
              inputDigest: record.event.data.inputDigest,
            });
          } catch (error) {
            if (error instanceof OperationError) {
              return c.json(
                { code: error.code, message: error.message },
                error.status as 400 | 403 | 409 | 500 | 503
              );
            }
            return c.json(
              {
                code: 'worker_control_storage_unavailable',
                message: 'Worker input confirmation could not be persisted.',
              },
              503
            );
          }
        }
        const nextExpected = commitSequenceChannel(session.events, record.sequence, fingerprint);
        session.liveEventSequences.set(record.sequence, canonicalJsonText(record));
        return c.json(acceptedControlBody(nextExpected), 200);
      });

      app.post('/worker-control/final-status', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (!sameLineage(session.lineage, envelope.lineage)) {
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
        const fingerprint = sha256Hex(canonicalTerminal);
        const check = checkSequenceChannel(c, session.events, envelope.sequence, fingerprint);
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'final_status_conflict', message: 'Final status was already accepted.' },
            409
          );
        }
        const acceptedAt = new Date().toISOString();
        const finalStatus: BrokerWorkerFinalStatus = {
          sequence: envelope.sequence,
          status: finalParsed.data.status,
          stopReason: finalParsed.data.stopReason,
          evidenceManifestDigests: finalParsed.data.evidenceManifestDigests,
          ...(finalParsed.data.diagnostics ? { diagnostics: finalParsed.data.diagnostics } : {}),
          rawBody: finalParsed.data,
          acceptedAt,
        };
        const nextExpected = commitSequenceChannel(session.events, envelope.sequence, fingerprint);
        session.finalStatus = finalStatus;
        session.liveEventSequences.set(envelope.sequence, canonicalTerminal);
        const waiters = session.finalStatusWaiters.splice(0);
        for (const waiter of waiters) waiter.resolve(finalStatus);
        return c.json(acceptedControlBody(nextExpected), 200);
      });

      app.post('/worker-control/artifacts', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (!sameLineage(session.lineage, parsed.data.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const fingerprint = sha256Hex(canonicalJsonText(parsed.data));
        const check = checkSequenceChannel(c, session.artifacts, parsed.data.sequence, fingerprint);
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
            403
          );
        }
        const nextExpected = commitSequenceChannel(
          session.artifacts,
          parsed.data.sequence,
          fingerprint
        );
        return c.json(acceptedControlBody(nextExpected), 200);
      });

      app.post('/worker-control/capability-summaries', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (!sameLineage(session.lineage, parsed.data.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const fingerprint = sha256Hex(canonicalJsonText(parsed.data));
        const check = checkSequenceChannel(
          c,
          session.capabilitySummaries,
          parsed.data.sequence,
          fingerprint
        );
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
            403
          );
        }
        const nextExpected = commitSequenceChannel(
          session.capabilitySummaries,
          parsed.data.sequence,
          fingerprint
        );
        return c.json(acceptedControlBody(nextExpected), 200);
      });

      app.post('/worker-control/supply-refresh-ack', async (c) => {
        const auth = authenticateControlSession(c);
        if (!auth.ok) return auth.response;
        const { session } = auth;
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
        if (!sameLineage(session.lineage, envelopeParsed.data.lineage)) {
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
        const fingerprint = sha256Hex(
          canonicalJsonText({ ...envelopeParsed.data, body: bodyParsed.data })
        );
        const check = checkSequenceChannel(
          c,
          session.supplyRefreshAck,
          envelopeParsed.data.sequence,
          fingerprint
        );
        if (check.state !== 'fresh') return check.response;
        if (session.finalStatus !== null) {
          return c.json(
            { code: 'worker_control_lease_not_live', message: 'Worker lease is closed.' },
            403
          );
        }
        const nextExpected = commitSequenceChannel(
          session.supplyRefreshAck,
          envelopeParsed.data.sequence,
          fingerprint
        );
        return c.json(acceptedControlBody(nextExpected), 200);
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
