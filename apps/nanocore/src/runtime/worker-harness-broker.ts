import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { canonicalWorkerLiveReport } from '@openkit/worker-protocol';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables } from '../auth/middleware.js';
import type { CoreApp } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { registerWorkerInferenceRoutes } from '../llm/gateway-routes.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from './worker-contract-check.js';
import {
  hashWorkerRouteToken,
  WorkerControlGateway,
  type WorkerControlRegistration,
} from './worker-control-gateway.js';

const HARNESS_POLL_SCHEMA = z
  .object({
    schemaVersion: z.literal(2),
    report: z.unknown(),
  })
  .strict();

const HARNESS_RESULT_SCHEMA = z
  .object({
    schemaVersion: z.literal(2),
    harnessInstanceId: z.string().min(1),
    operationId: z.string().min(1),
    sequence: z.number().int().positive(),
    disposition: z.enum(['succeeded', 'refused', 'unknown']),
    body: z.record(z.string(), z.unknown()),
  })
  .strict();

const WORKER_LINEAGE_SCHEMA = z
  .object({
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    launchId: z.string().min(1),
    packageSnapshotId: z.string().min(1),
    requestId: z.string().min(1).nullable().optional(),
  })
  .strict();

const WORKER_CONTROL_ENVELOPE_SCHEMA = z
  .object({
    schemaVersion: z.literal(2),
    operation: z.string().min(1),
    sequence: z.number().int().nonnegative(),
    lineage: WORKER_LINEAGE_SCHEMA,
    body: z.record(z.string(), z.unknown()),
  })
  .strict();

const WORKER_FINAL_STATUS_BODY_SCHEMA = z
  .object({
    status: z.enum([
      'blocked',
      'cancelled',
      'completed',
      'degraded',
      'failed',
      'interrupted',
      'lost',
    ]),
    stopReason: z.string().min(1),
    evidenceManifestDigests: z.record(z.string(), z.string()).default({}),
    diagnostics: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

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

interface PendingHarnessCommand {
  readonly operationId: string;
  readonly sequence: number;
  readonly operation: string;
  readonly body: Readonly<Record<string, unknown>>;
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

interface LiveControlSession {
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly controlTokenHash: string;
  readonly lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId: string | null;
  };
  nextExpectedSequence: number;
  readonly sequenceFingerprints: Map<number, string>;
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
  sendHarnessCommand(
    sandboxBindingRef: string,
    operation: string,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<BrokerHarnessResult>;
  registerWorkerSession(
    environmentPackage: AgentEnvironmentPackage,
    sandboxBindingRef: string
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

function sameLineage(
  expected: LiveControlSession['lineage'],
  observed: z.infer<typeof WORKER_LINEAGE_SCHEMA>
): boolean {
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
        nextSequence: 1,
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
      const sequence = session.nextSequence++;
      const operationId = `hop_${randomUUID()}`;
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
          body,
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

    registerWorkerSession(environmentPackage, sandboxBindingRef) {
      const registration = workerControlGateway.registerSession(environmentPackage, {
        sandboxBindingRef,
      });
      controlBySnapshotId.set(environmentPackage.snapshotId, {
        snapshotId: environmentPackage.snapshotId,
        sandboxBindingRef,
        controlTokenHash: registration.workerControlTokenHash,
        lineage: {
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          launchId: environmentPackage.scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
          requestId: environmentPackage.scope.requestId ?? null,
        },
        nextExpectedSequence: 0,
        sequenceFingerprints: new Map(),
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
        let json: unknown;
        try {
          json = await c.req.json();
        } catch {
          return c.json({ code: 'invalid_request', message: 'Malformed Harness poll JSON.' }, 400);
        }
        const parsed = HARNESS_POLL_SCHEMA.safeParse(json);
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
        return c.json(
          {
            schemaVersion: 2,
            harnessInstanceId: session.harnessInstanceId,
            operationId: next.operationId,
            sequence: next.sequence,
            operation: next.operation,
            body: next.body,
          },
          200
        );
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
        let json: unknown;
        try {
          json = await c.req.json();
        } catch {
          return c.json(
            { code: 'invalid_request', message: 'Malformed Harness result JSON.' },
            400
          );
        }
        const parsed = HARNESS_RESULT_SCHEMA.safeParse(json);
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
        session.inflight = null;
        session.settledByOperationId.set(data.operationId, { fingerprint });
        inflight.resolve({ disposition: data.disposition, body: data.body });
        return new Response(null, { status: 204 });
      });

      async function handleWorkerControl(
        c: Context,
        expectedOperation:
          | 'heartbeat'
          | 'final_status'
          | 'events'
          | 'artifacts'
          | 'capability_summaries'
          | 'supply_refresh_ack'
      ) {
        const token = bearerToken(c.req.header('authorization'));
        if (!token) {
          return c.json(
            { code: 'unauthorized', message: 'Worker control token is required.' },
            401
          );
        }
        const session = findControlSessionByToken(token);
        if (!session) {
          return c.json(
            { code: 'unauthorized', message: 'Worker control session is closed or unknown.' },
            401
          );
        }
        let json: unknown;
        try {
          json = await c.req.json();
        } catch {
          return c.json(
            { code: 'invalid_request', message: 'Malformed Worker control JSON.' },
            400
          );
        }
        const parsed = WORKER_CONTROL_ENVELOPE_SCHEMA.safeParse(json);
        if (!parsed.success || parsed.data.operation !== expectedOperation) {
          return c.json(
            { code: 'invalid_request', message: 'Invalid Worker control envelope.' },
            400
          );
        }
        const envelope = parsed.data;
        if (!sameLineage(session.lineage, envelope.lineage)) {
          return c.json(
            { code: 'forbidden', message: 'Worker control lineage does not match this session.' },
            403
          );
        }
        const fingerprint = sha256Hex(canonicalJsonText(envelope));
        const existingFingerprint = session.sequenceFingerprints.get(envelope.sequence);
        if (existingFingerprint !== undefined) {
          if (existingFingerprint !== fingerprint) {
            return c.json(
              { code: 'sequence_conflict', message: 'Worker control sequence conflict.' },
              409
            );
          }
          return c.json(
            {
              accepted: true,
              nextExpectedSequence: session.nextExpectedSequence,
              schemaVersion: 2,
            },
            200
          );
        }
        if (envelope.sequence < session.nextExpectedSequence) {
          return c.json(
            { code: 'sequence_stale', message: 'Worker control sequence is stale.' },
            409
          );
        }

        if (expectedOperation === 'final_status') {
          const finalParsed = WORKER_FINAL_STATUS_BODY_SCHEMA.safeParse(envelope.body);
          if (!finalParsed.success) {
            return c.json(
              { code: 'invalid_request', message: 'Invalid Worker final status body.' },
              400
            );
          }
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
            rawBody: envelope.body,
            acceptedAt,
          };
          session.sequenceFingerprints.set(envelope.sequence, fingerprint);
          session.nextExpectedSequence = Math.max(
            session.nextExpectedSequence,
            envelope.sequence + 1
          );
          session.finalStatus = finalStatus;
          const terminalEventType =
            finalStatus.status === 'completed' ? 'turn.completed' : 'turn.failed';
          session.liveEventSequences.set(
            envelope.sequence,
            canonicalJsonText({
              kind: 'event',
              lineage: envelope.lineage,
              schemaVersion: 1,
              sequence: envelope.sequence,
              event: {
                type: terminalEventType,
                data: envelope.body,
              },
            })
          );
          const waiters = session.finalStatusWaiters.splice(0);
          for (const waiter of waiters) waiter.resolve(finalStatus);
          return c.json(
            {
              accepted: true,
              nextExpectedSequence: session.nextExpectedSequence,
              schemaVersion: 2,
            },
            200
          );
        }

        session.sequenceFingerprints.set(envelope.sequence, fingerprint);
        session.nextExpectedSequence = Math.max(
          session.nextExpectedSequence,
          envelope.sequence + 1
        );
        if (expectedOperation === 'events' && envelope.body.event) {
          session.liveEventSequences.set(
            envelope.sequence,
            canonicalJsonText({
              kind: 'event',
              lineage: envelope.lineage,
              schemaVersion: 1,
              sequence: envelope.sequence,
              event: envelope.body.event,
            })
          );
        }
        return c.json(
          {
            accepted: true,
            nextExpectedSequence: session.nextExpectedSequence,
            schemaVersion: 2,
          },
          200
        );
      }

      app.post('/worker-control/heartbeat', (c) => handleWorkerControl(c, 'heartbeat'));
      app.post('/worker-control/final-status', (c) => handleWorkerControl(c, 'final_status'));
      app.post('/worker-control/events', (c) => handleWorkerControl(c, 'events'));
      app.post('/worker-control/artifacts', (c) => handleWorkerControl(c, 'artifacts'));
      app.post('/worker-control/capability-summaries', (c) =>
        handleWorkerControl(c, 'capability_summaries')
      );
      app.post('/worker-control/supply-refresh-ack', (c) =>
        handleWorkerControl(c, 'supply_refresh_ack')
      );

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
