import { randomUUID } from 'node:crypto';
import type { Http2Session } from 'node:http2';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { Context, Hono } from 'hono';
import { asApiError, asInvalidRequestError } from '../api-errors.js';
import type { AuthVariables } from '../auth/middleware.js';
import { OperationError } from '../operation-error.js';
import { projectOutcomeForRoute } from '../storage/core-write-outcomes.js';
import { deadlineFromTimeoutMs, remainingTimeMs } from '../storage/core-write-time.js';
import type { StorageResult } from '../storage/storage-owner.js';
import type { NanoHostCalls } from './nanohost-calls.js';
import { endedInSilence } from './nanohost-physical-connections.js';
import { completeAdmittedTransportAllocation } from './nanohost-place.js';
import { createRefusalLog } from './nanohost-refusal-log.js';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  NanoHostRuntimeTargetRecord,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
} from './nanohost-runtime-target.js';
import {
  createAdmissionPublicationTracker,
  mapTransportAdmissionProjection,
} from './nanohost-transport-helpers.js';
import {
  getNanoHostTransportDeliveryOffMain,
  mutateNanoHostTransportOffMain,
} from './nanohost-transport-native.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
  resolveTargetPublicationBarrier,
  transitionAdmittedNanoHostRuntimeTarget,
} from './nanohost-transport-owner.js';
import transportRevision from './nanohost-transport-revision.json' with { type: 'json' };
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';
import {
  consumeNanoHostPhysicalConnectionAdmission,
  isNanoHostPhysicalConnectionContext,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';
import { findNanoHostTransportTokenOffMain } from './nanohost-transport-storage-ops.js';
import { evaluateNanoHostTransportTokenUsability } from './nanohost-transport-token.js';
import {
  type NanoHostTransportTokenRecord,
  prepareNanoHostTransportVerification,
  type verifyNanoHostTransportTokenRecord,
} from './nanohost-transport-token-store.js';
import {
  type ExactCloseIdentity,
  formatAllocationOccurrenceKey,
  formatCloseOccurrenceKey,
  freezeTransportAdmission,
} from './nanohost-transport-utils.js';

/** Input for admitting one native NanoHost physical connection. */
export interface AdmitNanoHostTransportConnectionInput {
  /** Presented NanoHost transport Token secret. */
  readonly secret: string;
  /** Opaque physical connection from the native HTTP/2 server context. */
  readonly physicalConnection: object | null;
  /** Exact compiled transport revision presented on the native admission header. */
  readonly transportRevision: string | undefined;
  /** Durable RuntimeTarget id selected by deployment configuration. */
  readonly targetId?: string;
  /** Optional explicit set of permitted Host identity IDs for multi-target deployments. */
  readonly allowedIdentityIds?: ReadonlySet<string> | undefined;
  /** Optional verification clock. */
  readonly now?: Date;
  /** Cancellation of the original admission request. */
  readonly signal?: AbortSignal;
  /** Optional last-use channel label. */
  readonly channel?: string;
  /** Optional last-use source summary. */
  readonly source?: string;
}

/** Successful production admission result. */
export interface AdmitNanoHostTransportConnectionSuccess {
  /** Admission succeeded. */
  readonly ok: true;
  /** Verified token id. */
  readonly tokenId: string;
  /** Configured NanoHost identity from the verified Token. */
  readonly identityId: string;
  /** Deployment binding from the verified Token. */
  readonly deploymentId: string;
  /** Authority-allocated connection generation. */
  readonly connectionGeneration: number;
}

/** Failed production admission result. */
export interface AdmitNanoHostTransportConnectionFailure {
  /** Admission failed. */
  readonly ok: false;
  /** Stable machine-readable failure reason (no secret material). */
  readonly reason:
    | 'missing_connection_context'
    | 'unauthorized'
    | 'rejected'
    | 'host_connected'
    | 'other_host_configured'
    | 'storage_unavailable'
    | 'nanohost_protocol_mismatch';
}

/** Result of admitting one NanoHost transport connection generation. */
export type AdmitNanoHostTransportConnectionResult =
  | AdmitNanoHostTransportConnectionSuccess
  | AdmitNanoHostTransportConnectionFailure;

type TransportAdmissionStorage = {
  verify(
    secret: string,
    options: NonNullable<Parameters<typeof verifyNanoHostTransportTokenRecord>[2]>
  ): Promise<NanoHostTransportTokenRecord | null>;
  readCurrent(
    tokenId: string,
    now?: Date
  ): NanoHostTransportTokenRecord | null | Promise<NanoHostTransportTokenRecord | null>;
  allocate(
    input: AllocateNanoHostRuntimeTargetConnectionGenerationInput,
    connection: Http2Session
  ): Promise<{
    readonly target: NanoHostRuntimeTargetRecord;
    /** The allocation occurrence id that its close keys embed (A-4). */
    readonly allocationId?: string;
    closeDisconnected?(
      authoritativeGeneration: number | null,
      closeIdentity?: ExactCloseIdentity
    ): Promise<void>;
    finishAllocationPublication?(): void;
  }>;
  close(
    input: RecordNanoHostRuntimeTargetConnectionCloseInput,
    closeIdentity?: ExactCloseIdentity
  ): Promise<unknown>;
};

// Shared budget across verify, readCurrent, and allocate (14 s + 2 s predecessor check < 20 s Host CORE_ANSWER_LIMIT).
const ADMISSION_STORAGE_TIMEOUT_MS = 14_000;
const ADMISSION_CLOSE_TIMEOUT_MS = 10_000;

class NanoHostTransportStorageUnavailable extends Error {}

function requireNativeResult<Value>(
  result: StorageResult<'nanohost' | 'control-kernel', Value>
): Value {
  if (result.state !== 'ready') throw new NanoHostTransportStorageUnavailable('transition');
  return result.value;
}

/** Admits transport only through the admitted native owner and the exact original epoch decision. */
export async function admitNativeNanoHostTransportConnection(
  storage: AdmittedNanoHostTransportStorage,
  authority: NanoHostTransportSessionAuthority,
  input: AdmitNanoHostTransportConnectionInput,
  calls: NanoHostCalls
): Promise<AdmitNanoHostTransportConnectionResult> {
  input = freezeTransportAdmission(input);
  const { owner, v2 } = storage;
  const barrier = resolveTargetPublicationBarrier(storage);
  const tracker = createAdmissionPublicationTracker(barrier, input.signal);
  const admissionDeadline = deadlineFromTimeoutMs(ADMISSION_STORAGE_TIMEOUT_MS);
  const transition = async (
    target: Parameters<typeof transitionAdmittedNanoHostRuntimeTarget>[1],
    closeIdentity?: ExactCloseIdentity
  ) =>
    requireNativeResult(
      await transitionAdmittedNanoHostRuntimeTarget(
        storage,
        target,
        closeIdentity
          ? { occurrenceId: closeIdentity.originalOccurrenceKey, closeIdentity }
          : undefined
      )
    );
  try {
    return await admitTransportConnection(
      {
        async verify(secret, options) {
          let budgetMs = Math.ceil(remainingTimeMs(admissionDeadline));
          if (budgetMs <= 0) throw new NanoHostTransportStorageUnavailable('verify:budget');
          await tracker.waitBeforeNativeRead(
            budgetMs,
            () => new NanoHostTransportStorageUnavailable('verify:barrier')
          );
          const request = prepareNanoHostTransportVerification(secret, options);
          if (!request) return null;
          if (storage.dataRoot) {
            budgetMs = Math.ceil(remainingTimeMs(admissionDeadline));
            if (budgetMs <= 0) throw new NanoHostTransportStorageUnavailable('verify:budget');
            // Also a Host that Core refuses now still runs. Only a withdrawn Token does not count, so that
            // a machine that nobody can switch off cannot hold up the decision about it for ever.
            const tokenId = await findNanoHostTransportTokenOffMain(
              storage.dataRoot,
              request.tokenHash,
              {
                ...(input.signal ? { signal: input.signal } : {}),
                timeoutMs: budgetMs,
              }
            );
            if (tokenId) calls.record(tokenId);
          }
          budgetMs = Math.ceil(remainingTimeMs(admissionDeadline));
          if (budgetMs <= 0) throw new NanoHostTransportStorageUnavailable('verify:budget');
          const result = storage.dataRoot
            ? await mutateNanoHostTransportOffMain(storage.dataRoot, request, {
                ...(input.signal ? { signal: input.signal } : {}),
                timeoutMs: budgetMs,
              })
            : await owner.transport(request);
          if (result.kind !== 'record')
            throw new NanoHostTransportStorageUnavailable('verify:result');
          return result.record;
        },
        async readCurrent(tokenId, now) {
          let budgetMs = Math.ceil(remainingTimeMs(admissionDeadline));
          if (budgetMs <= 0) throw new NanoHostTransportStorageUnavailable('read-current:budget');
          await tracker.waitBeforeNativeRead(
            budgetMs,
            () => new NanoHostTransportStorageUnavailable('read-current:barrier')
          );
          if (!storage.dataRoot)
            throw new NanoHostTransportStorageUnavailable('read-current:data-root');
          budgetMs = Math.ceil(remainingTimeMs(admissionDeadline));
          if (budgetMs <= 0) throw new NanoHostTransportStorageUnavailable('read-current:budget');
          const observed = await getNanoHostTransportDeliveryOffMain(storage.dataRoot, tokenId, {
            ...(input.signal ? { signal: input.signal } : {}),
            timeoutMs: budgetMs,
          });
          return observed && evaluateNanoHostTransportTokenUsability(observed.token, now).usable
            ? observed.token
            : null;
        },
        async allocate(target, connection) {
          if (!owner.allocateTransportConnection)
            throw new NanoHostTransportStorageUnavailable('allocate:owner');
          if (barrier && barrier.activeStage(target.targetId) !== null) {
            const waited = await barrier.awaitPublished(
              target.targetId,
              admissionDeadline,
              input.signal
            );
            if (waited.state !== 'published')
              throw new NanoHostTransportStorageUnavailable(`allocate:barrier:${waited.state}`);
          }
          if (Math.ceil(remainingTimeMs(admissionDeadline)) <= 0) {
            throw new NanoHostTransportStorageUnavailable('allocate:budget');
          }
          const allocationId = randomUUID();
          const occurrenceKey = formatAllocationOccurrenceKey(target.targetId, allocationId);
          const allocToken = barrier?.beginPublication(
            target.targetId,
            occurrenceKey,
            'allocating'
          );
          tracker.setActiveToken(allocToken);
          const onConnectionClose = () => {
            tracker.releaseOwnAllocToken(0);
          };
          if (connection.closed || connection.destroyed) {
            tracker.releaseOwnAllocToken(0);
          } else {
            connection.once('close', onConnectionClose);
            tracker.setActiveCleanup(() => {
              connection.off('close', onConnectionClose);
            });
          }
          try {
            const allocated = await owner.allocateTransportConnection(
              storage.kernel,
              { ...target, kind: 'allocate' },
              connection,
              allocationId,
              {
                deadline: admissionDeadline,
                ...(input.signal ? { signal: input.signal } : {}),
              }
            );
            return {
              target: allocated.target,
              allocationId,
              finishAllocationPublication: () => {
                tracker.releaseOwnAllocToken(allocated.target.connectionGeneration);
              },
              closeDisconnected: async (authoritativeGeneration, closeIdentity) => {
                tracker.releaseOwnAllocToken(allocated.target.connectionGeneration);
                const identity: ExactCloseIdentity = closeIdentity ?? {
                  originalOccurrenceKey: formatCloseOccurrenceKey({
                    form: 'close-disconnected',
                    targetId: target.targetId,
                    generation: null,
                    id: allocationId,
                  }),
                  closedGeneration: allocated.target.connectionGeneration,
                  observedAuthorityGeneration: authoritativeGeneration,
                  entry: 'close-disconnected',
                };
                if (v2) {
                  const res = await v2.submitTargetClose({
                    targetId: target.targetId,
                    closeIdentity: identity,
                    expectedTenure: null,
                    deadline: deadlineFromTimeoutMs(ADMISSION_CLOSE_TIMEOUT_MS),
                    liveControl: { signal: input.signal },
                  });
                  if (!res.ok) throw new NanoHostClassifiedWriteError(res.outcome);
                  return;
                }
                if (barrier && barrier.activeStage(target.targetId) !== null) {
                  const waited = await barrier.awaitPublished(
                    target.targetId,
                    deadlineFromTimeoutMs(ADMISSION_CLOSE_TIMEOUT_MS),
                    input.signal
                  );
                  if (waited.state !== 'published') throw new NanoHostTransportStorageUnavailable();
                }
                const closeToken = barrier?.beginPublication(
                  target.targetId,
                  identity.originalOccurrenceKey,
                  'closing'
                );
                try {
                  const latestAuthority =
                    authority.authoritativeGeneration(target.identityId) ?? authoritativeGeneration;
                  await allocated.closeDisconnected(latestAuthority);
                  if (closeToken && barrier) {
                    barrier.completePublication(closeToken, identity.closedGeneration);
                  }
                } catch (err) {
                  if (closeToken && barrier) {
                    barrier.markPublicationLost(
                      closeToken,
                      err instanceof Error ? err.message : 'close_disconnected_failed'
                    );
                  }
                  throw err;
                }
              },
            };
          } catch (err) {
            tracker.failOwnAllocToken(err instanceof Error ? err.message : 'allocate_failed');
            throw err;
          }
        },
        async close(target, closeIdentity) {
          tracker.releaseOwnAllocToken(target.closedGeneration);
          const identity: ExactCloseIdentity = closeIdentity ?? {
            originalOccurrenceKey: formatCloseOccurrenceKey({
              form: 'session-close',
              targetId: target.targetId,
              generation: target.closedGeneration,
              id: randomUUID(),
            }),
            closedGeneration: target.closedGeneration,
            observedAuthorityGeneration: target.authoritativeGeneration,
            entry: 'session-close',
          };
          if (v2) {
            const res = await v2.submitTargetClose({
              targetId: target.targetId,
              closeIdentity: identity,
              expectedTenure: null,
              deadline: deadlineFromTimeoutMs(ADMISSION_CLOSE_TIMEOUT_MS),
              liveControl: { signal: input.signal },
            });
            if (!res.ok) throw new NanoHostClassifiedWriteError(res.outcome);
            return res.value;
          }
          return transition({ ...target, kind: 'close' }, identity);
        },
      },
      authority,
      input
    );
  } catch (error) {
    tracker.releaseOwnAllocToken(0);
    if (error instanceof NanoHostClassifiedWriteError) {
      const projection = projectOutcomeForRoute('transport-admission', error.outcome, {
        headersSent: false,
        streamClosed: false,
        destroyed: false,
      });
      const mapped = mapTransportAdmissionProjection(error.outcome, projection);
      if (mapped.reason === 'storage_unavailable') {
        try {
          logRedactedErrorCause('nanohost_transport_admission_storage_unavailable', error, {
            stage: 'classified-write',
            outcomeClass: error.outcome.outcomeClass,
          });
        } catch {
          // A cause log cannot replace the fixed result.
        }
      }
      return mapped;
    }
    // The stored record of the Host refuses this connection. Its storage works, so waiting changes nothing.
    if (error instanceof OperationError && error.code === 'runtime_target_refused') {
      logRedactedErrorCause('nanohost_admission_refused_by_its_record', error, {});
      return { ok: false, reason: 'rejected' };
    }
    // A missing read, refused epoch or unknown owner commit cannot admit the physical connection.
    try {
      logRedactedErrorCause('nanohost_transport_admission_storage_unavailable', error, {
        stage: error instanceof NanoHostTransportStorageUnavailable ? error.message : 'admission',
      });
    } catch {
      // A cause log cannot replace the fixed result.
    }
    return { ok: false, reason: 'storage_unavailable' };
  } finally {
    tracker.releaseOwnAllocToken(0);
  }
}

async function admitTransportConnection(
  storage: TransportAdmissionStorage,
  authority: NanoHostTransportSessionAuthority,
  request: AdmitNanoHostTransportConnectionInput
): Promise<AdmitNanoHostTransportConnectionResult> {
  const verified = await storage.verify(request.secret, {
    channel: request.channel ?? 'nanohost-transport',
    source: request.source ?? 'session-admit',
    ...(request.now ? { now: request.now } : {}),
  });

  const current = verified ? await storage.readCurrent(verified.tokenId, request.now) : null;
  if (
    !verified ||
    !current ||
    current.ownerNanoHostIdentityId !== verified.ownerNanoHostIdentityId ||
    current.deploymentId !== verified.deploymentId
  ) {
    return { ok: false, reason: 'unauthorized' };
  }

  const physicalConnection = request.physicalConnection;
  if (!physicalConnection || !isNanoHostPhysicalConnectionContext(physicalConnection)) {
    return { ok: false, reason: 'missing_connection_context' };
  }
  const connection = physicalConnection as Http2Session;
  if (
    connection.destroyed ||
    connection.closed ||
    authority.connectionGeneration(physicalConnection) !== null
  ) {
    return { ok: false, reason: 'rejected' };
  }

  if (request.transportRevision !== String(transportRevision)) {
    return { ok: false, reason: 'nanohost_protocol_mismatch' };
  }

  // The place belongs to the Host(s) that the configuration names. A Token of an unconfigured Host
  // must not take a place or its record.
  if (request.allowedIdentityIds) {
    if (!request.allowedIdentityIds.has(verified.ownerNanoHostIdentityId)) {
      return { ok: false, reason: 'other_host_configured' };
    }
  } else if (request.targetId && request.targetId !== verified.ownerNanoHostIdentityId) {
    return { ok: false, reason: 'other_host_configured' };
  }

  if (!consumeNanoHostPhysicalConnectionAdmission(physicalConnection)) {
    return { ok: false, reason: 'rejected' };
  }

  // Allocation and its closed-physical continuation are one accepted producer lifetime.
  return completeAdmittedTransportAllocation(
    storage,
    authority,
    verified,
    physicalConnection,
    connection,
    request
  );
}

/**
 * Registers the NanoHost transport session admission HTTP route.
 *
 * These routes are the production NanoHost→NanoCore admission path. They verify
 * the presented `nanohost-transport` Token themselves and are not product App API
 * actor paths.
 *
 * @param dependencies Route dependencies owned by the app composition root.
 */
export function registerNanoHostTransportAdmissionRoutes({
  app,
  nativeStorage,
  nanoHostConfig,
  allowedIdentityIds,
  readConfiguredMaxSandboxes,
  sessionAuthority,
  calls,
}: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly nativeStorage?: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
  readonly nanoHostConfig?: OpenKitNanoHostConfig;
  readonly allowedIdentityIds?: ReadonlySet<string> | undefined;
  readonly readConfiguredMaxSandboxes?: () => number | undefined;
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
  readonly calls: NanoHostCalls;
}): void {
  const refusals = createRefusalLog();

  app.post('/api/nanohost/transport/session/admit', async (c) => {
    if (nativeStorage?.state !== 'ready') {
      try {
        logRedactedErrorCause(
          'nanohost_transport_admission_storage_unavailable',
          new Error('native_storage_not_ready'),
          { stage: 'native-storage', storageState: nativeStorage?.state ?? 'missing' }
        );
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return unavailableAdmission();
    }

    const secret = readBearerSecret(c);
    if (!secret) {
      refusals.refused('missing_token');
      return asApiError(
        'NanoHost transport Token required.',
        'nanohost_transport_admission_unauthorized',
        401
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch (cause) {
      try {
        logRedactedErrorCause('replaced_error', cause);
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return asInvalidRequestError(
        new Error('Invalid JSON body.'),
        'nanohost_transport_admission_invalid_request'
      );
    }

    const parsed = parseAdmitBody(body);
    if (!parsed.ok) {
      refusals.refused('invalid_request');
      return asInvalidRequestError(
        new Error(parsed.message),
        'nanohost_transport_admission_invalid_request'
      );
    }

    const physicalConnection = readNanoHostPhysicalConnectionContext(
      (c.env as { readonly incoming?: unknown } | undefined)?.incoming
    );
    const input = {
      channel: 'nanohost-transport',
      physicalConnection,
      transportRevision: c.req.header('x-openkit-nanohost-transport-revision'),
      secret,
      source: 'session-admit-http',
      signal: c.req.raw.signal,
      ...(allowedIdentityIds
        ? { allowedIdentityIds }
        : nanoHostConfig?.identityId
          ? { targetId: nanoHostConfig.identityId }
          : {}),
    };
    const admitted = await admitNativeNanoHostTransportConnection(
      nativeStorage.value,
      sessionAuthority,
      input,
      calls
    );

    if (!admitted.ok) {
      if (admitted.reason === 'storage_unavailable') return unavailableAdmission();
      refusals.refused(admitted.reason);
      if (admitted.reason === 'nanohost_protocol_mismatch') {
        return asApiError(
          'NanoHost transport revision does not match NanoCore.',
          'nanohost_protocol_mismatch',
          409
        );
      }
      if (admitted.reason === 'other_host_configured') {
        return asApiError(
          'NanoCore is configured to work with another NanoHost.',
          'nanohost_transport_other_host_configured',
          409
        );
      }
      if (admitted.reason === 'host_connected') {
        return asApiError(
          'Another connection of this NanoHost works with NanoCore.',
          'nanohost_transport_host_connected',
          409
        );
      }
      const status = admitted.reason === 'unauthorized' ? 401 : 409;
      return asApiError(
        admitted.reason === 'unauthorized'
          ? 'NanoHost transport Token required.'
          : admitted.reason === 'missing_connection_context'
            ? 'NanoHost transport native connection context required.'
            : 'NanoHost transport physical connection was rejected.',
        admitted.reason === 'unauthorized'
          ? 'nanohost_transport_admission_unauthorized'
          : admitted.reason === 'missing_connection_context'
            ? 'nanohost_transport_admission_missing_connection_context'
            : 'nanohost_transport_admission_rejected',
        status
      );
    }

    refusals.admitted();
    if (physicalConnection) {
      const connection = physicalConnection as Http2Session;
      calls.bind(connection, admitted.tokenId);
      // A connection that Core closed because nobody answered on it says nothing about its Host.
      connection.once('close', () => {
        if (!endedInSilence(connection)) calls.heard(connection);
      });
    }

    const configuredMaxSandboxes = readConfiguredMaxSandboxes
      ? readConfiguredMaxSandboxes()
      : nanoHostConfig?.maxSandboxes;
    c.header('x-openkit-nanohost-transport-revision', String(transportRevision));
    return c.json({
      tokenId: admitted.tokenId,
      identityId: admitted.identityId,
      deploymentId: admitted.deploymentId,
      connectionGeneration: admitted.connectionGeneration,
      role: 'authoritative',
      mayCarryWork: true,
      ...(configuredMaxSandboxes !== undefined ? { maxSandboxes: configuredMaxSandboxes } : {}),
    });
  });
}

function unavailableAdmission(): Response {
  return asApiError(
    'NanoHost transport token storage is unavailable.',
    'nanohost_transport_storage_unavailable',
    503
  );
}

/**
 * Reads the bearer secret from an admission request.
 *
 * @param c Hono context.
 * @returns Bearer secret or null.
 */
function readBearerSecret(c: Context<{ Variables: AuthVariables }>): string | null {
  const authorization = c.req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match?.[1]?.trim() || null;
}

/**
 * Parses an admit request body.
 *
 * @param body Unknown JSON body.
 * @returns Parsed fields or an error message.
 */
function parseAdmitBody(body: unknown): { ok: true } | { ok: false; message: string } {
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? { ok: true }
    : { ok: false, message: 'Admit body must be an object.' };
}
