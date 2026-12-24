import { randomUUID } from 'node:crypto';
import type { Http2Session } from 'node:http2';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  NanoHostRuntimeTargetRecord,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
} from '../runtime/nanohost-runtime-target.js';
import { readNanoHostFencingTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import type {
  CoreWriteClassifiedOutcome,
  RouteOutcomeProjection as CoreWriteRouteProjection,
} from '../storage/core-write-outcomes.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import type {
  AdmittedNanoHostTransportStorage,
  TargetPublicationBarrierController,
} from '../storage/nanohost-transport-owner.js';
import {
  type ExactCloseIdentity,
  formatCloseOccurrenceKey,
  type HostTenureBinding,
  type TargetPublicationBarrier,
  type TargetPublicationToken,
} from '../storage/nanohost-transport-utils.js';
import { nanoHostConnectionAnswers } from './nanohost-physical-connections.js';
import { getNanoHostTransportTokenOffMain } from './nanohost-transport-native.js';
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';
import type { NanoHostTransportTokenRecord } from './nanohost-transport-token-store.js';

const FENCING_READ_TIMEOUT_MS = 10_000;

export async function readFencingTarget(
  storage: AdmittedNanoHostTransportStorage,
  identityId: string
): Promise<{ readonly connectionGeneration: number; readonly targetId: string } | undefined> {
  if (!storage.dataRoot) {
    throw new Error('NanoHost transport storage is unavailable.');
  }
  const target = await readNanoHostFencingTargetOffMain(storage.dataRoot, identityId, {
    timeoutMs: FENCING_READ_TIMEOUT_MS,
  });
  return target ?? undefined;
}

export async function readFencingToken(
  storage: AdmittedNanoHostTransportStorage,
  tokenId: string
): Promise<NanoHostTransportTokenRecord | null> {
  if (!storage.dataRoot) {
    throw new Error('NanoHost transport storage is unavailable.');
  }
  return getNanoHostTransportTokenOffMain(storage.dataRoot, tokenId, {
    timeoutMs: FENCING_READ_TIMEOUT_MS,
  });
}

export interface AdmissionPublicationTracker {
  setActiveToken(token: TargetPublicationToken | undefined): void;
  setActiveCleanup(cleanup: (() => void) | undefined): void;
  releaseOwnAllocToken(generation: number): void;
  failOwnAllocToken(reason: string): void;
  waitBeforeNativeRead(timeoutMs: number, onUnavailable: () => Error): Promise<void>;
}

export function createAdmissionPublicationTracker(
  barrier: TargetPublicationBarrierController | undefined,
  signal: AbortSignal | undefined
): AdmissionPublicationTracker {
  let activeOwnAllocToken: TargetPublicationToken | undefined;
  let activeOwnAllocCleanup: (() => void) | undefined;
  return {
    setActiveToken(token) {
      activeOwnAllocToken = token;
    },
    setActiveCleanup(cleanup) {
      activeOwnAllocCleanup = cleanup;
    },
    releaseOwnAllocToken(generation) {
      activeOwnAllocCleanup?.();
      activeOwnAllocCleanup = undefined;
      const token = activeOwnAllocToken;
      activeOwnAllocToken = undefined;
      if (token && barrier) {
        barrier.completePublication(token, generation);
      }
    },
    failOwnAllocToken(reason) {
      activeOwnAllocCleanup?.();
      activeOwnAllocCleanup = undefined;
      const failedToken = activeOwnAllocToken;
      activeOwnAllocToken = undefined;
      if (failedToken && barrier) {
        barrier.markPublicationLost(failedToken, reason);
      }
    },
    async waitBeforeNativeRead(timeoutMs, onUnavailable) {
      if (activeOwnAllocToken) return;
      if (!barrier || !barrier.hasActivePublication()) return;
      const waited = await barrier.awaitAnyActivePublication(
        deadlineFromTimeoutMs(timeoutMs),
        signal
      );
      if (waited.state !== 'published') throw onUnavailable();
    },
  };
}

export function mapTransportAdmissionProjection(
  outcome: CoreWriteClassifiedOutcome,
  projection: CoreWriteRouteProjection
):
  | { readonly ok: false; readonly reason: 'storage_unavailable' }
  | { readonly ok: false; readonly reason: 'unauthorized' }
  | { readonly ok: false; readonly reason: 'nanohost_protocol_mismatch' }
  | { readonly ok: false; readonly reason: 'rejected' } {
  switch (projection.outcomeClass) {
    case 'temporary':
      return { ok: false, reason: 'storage_unavailable' };
    case 'refused': {
      const code = outcome.outcomeClass === 'refused' ? outcome.domainCode : '';
      if (code === 'unauthorized' || code === 'nanohost_transport_admission_unauthorized') {
        return { ok: false, reason: 'unauthorized' };
      }
      if (code === 'nanohost_protocol_mismatch') {
        return { ok: false, reason: 'nanohost_protocol_mismatch' };
      }
      return { ok: false, reason: 'rejected' };
    }
    case 'unknown':
      return { ok: false, reason: 'storage_unavailable' };
    default: {
      const exhaustive: never = projection.outcomeClass;
      throw new Error(`Unhandled transport-admission outcome class: ${String(exhaustive)}`);
    }
  }
}

export interface SessionRecordLike {
  readonly identityId: string;
  readonly connectionGeneration: number;
  readonly connectionId: string;
  targetId: string;
  deploymentId: string;
  physicalEpoch: string;
  receiptStoreId: string;
  revokedSynchronously: boolean;
  closeOccurrenceKey: string | null;
}

export function createNanoHostSessionAuthorityExtensions<RecordType extends SessionRecordLike>(
  sessionsByConnection: WeakMap<object, RecordType>
) {
  let publicationBarrier: TargetPublicationBarrier | undefined;
  const toTenureBinding = (record: RecordType): HostTenureBinding => ({
    targetId: record.targetId,
    deploymentId: record.deploymentId,
    identityId: record.identityId,
    physicalEpoch: record.physicalEpoch,
    connectionGeneration: record.connectionGeneration,
    connectionId: record.connectionId,
    receiptStoreId: record.receiptStoreId,
  });

  const revokeRecordSynchronously = (
    record: RecordType,
    observedAuthorityGeneration: number | null,
    entry: ExactCloseIdentity['entry'] = 'session-close'
  ): string => {
    const originalOccurrenceKey =
      record.closeOccurrenceKey ??
      formatCloseOccurrenceKey({
        form: entry === 'session-close' ? 'session-close' : 'disconnected',
        targetId: record.targetId,
        generation: record.connectionGeneration,
        id: record.connectionId,
      });
    record.closeOccurrenceKey = originalOccurrenceKey;
    if (!record.revokedSynchronously) {
      record.revokedSynchronously = true;
      publicationBarrier?.revokeSessionSynchronously(toTenureBinding(record), {
        originalOccurrenceKey,
        closedGeneration: record.connectionGeneration,
        observedAuthorityGeneration,
        entry,
      });
    }
    return originalOccurrenceKey;
  };

  return {
    revokeRecordSynchronously,
    methods: {
      connectionId(physicalConnection: object): string | null {
        return sessionsByConnection.get(physicalConnection)?.connectionId ?? null;
      },
      bindPublicationBarrier(barrier: TargetPublicationBarrier): void {
        publicationBarrier = barrier;
      },
      bindSessionTargetTenure(
        physicalConnection: object,
        tenure: {
          readonly targetId: string;
          readonly deploymentId: string;
          readonly physicalEpoch: string;
          readonly receiptStoreId: string;
        }
      ): HostTenureBinding | null {
        const record = sessionsByConnection.get(physicalConnection);
        if (!record) return null;
        record.targetId = tenure.targetId;
        record.deploymentId = tenure.deploymentId;
        record.physicalEpoch = tenure.physicalEpoch;
        record.receiptStoreId = tenure.receiptStoreId;
        return toTenureBinding(record);
      },
    },
  };
}

/** Storage adapter slice required after a transport token and physical connection are verified. */
export interface AdmittedTransportAllocationStorage {
  readCurrent(
    tokenId: string,
    now?: Date
  ): NanoHostTransportTokenRecord | null | Promise<NanoHostTransportTokenRecord | null>;
  allocate(
    input: AllocateNanoHostRuntimeTargetConnectionGenerationInput,
    connection: Http2Session
  ): Promise<{
    readonly target: NanoHostRuntimeTargetRecord;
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
}

/** Completes generation allocation, re-check, and session admission in one single-owner Hosts helper. */
export async function completeAdmittedTransportAllocation(
  storage: AdmittedTransportAllocationStorage,
  authority: NanoHostTransportSessionAuthority,
  verified: NanoHostTransportTokenRecord,
  physicalConnection: object,
  connection: Http2Session,
  request: { readonly targetId?: string | undefined; readonly now?: Date | undefined }
): Promise<
  | {
      readonly ok: true;
      readonly tokenId: string;
      readonly identityId: string;
      readonly deploymentId: string;
      readonly connectionGeneration: number;
      readonly role: 'authoritative' | 'candidate';
      readonly mayCarryWork: boolean;
    }
  | { readonly ok: false; readonly reason: 'rejected' }
> {
  const targetId = request.targetId?.trim() || verified.ownerNanoHostIdentityId;
  const observedAt = (request.now ?? new Date()).toISOString();
  const { target, allocationId, closeDisconnected, finishAllocationPublication } =
    await storage.allocate(
      {
        deploymentId: verified.deploymentId,
        identityId: verified.ownerNanoHostIdentityId,
        observedAt,
        targetId,
      },
      connection
    );
  const allocation =
    allocationId !== undefined
      ? { targetId, generation: null, id: allocationId }
      : { targetId, generation: target.connectionGeneration, id: randomUUID() };
  const authoritativeGeneration = () =>
    authority.authoritativeGeneration(verified.ownerNanoHostIdentityId);
  const closeAllocated = () => {
    const observedAuthorityGeneration = authoritativeGeneration();
    const closeIdentity: ExactCloseIdentity = {
      originalOccurrenceKey: formatCloseOccurrenceKey({ form: 'close-allocated', ...allocation }),
      closedGeneration: target.connectionGeneration,
      observedAuthorityGeneration,
      entry: 'session-close',
    };
    return storage.close(
      {
        authoritativeGeneration: observedAuthorityGeneration,
        closedGeneration: target.connectionGeneration,
        observedAt,
        targetId,
      },
      closeIdentity
    );
  };
  const connectionClosed = () => connection.destroyed || connection.closed;
  const closePhysicalAllocation = () => {
    const observedAuthorityGeneration = authoritativeGeneration();
    const closeIdentity: ExactCloseIdentity = {
      originalOccurrenceKey: formatCloseOccurrenceKey({
        form: 'close-disconnected',
        ...allocation,
      }),
      closedGeneration: target.connectionGeneration,
      observedAuthorityGeneration,
      entry: 'close-disconnected',
    };
    return closeDisconnected
      ? closeDisconnected(observedAuthorityGeneration, closeIdentity)
      : storage.close(
          {
            authoritativeGeneration: observedAuthorityGeneration,
            closedGeneration: target.connectionGeneration,
            observedAt,
            targetId,
          },
          closeIdentity
        );
  };
  if (connectionClosed()) {
    await closePhysicalAllocation();
    return { ok: false, reason: 'rejected' };
  }
  let admittedToken: NanoHostTransportTokenRecord | null;
  try {
    const current = storage.readCurrent(verified.tokenId, request.now);
    admittedToken = current instanceof Promise ? await current : current;
  } catch (error) {
    if (connectionClosed()) {
      await closePhysicalAllocation();
      return { ok: false, reason: 'rejected' };
    }
    await closeAllocated();
    throw error;
  }
  if (connectionClosed()) {
    await closePhysicalAllocation();
    return { ok: false, reason: 'rejected' };
  }
  if (
    !admittedToken ||
    admittedToken.ownerNanoHostIdentityId !== verified.ownerNanoHostIdentityId ||
    admittedToken.deploymentId !== verified.deploymentId
  ) {
    await closeAllocated();
    return { ok: false, reason: 'rejected' };
  }
  const session = authority.admit({
    connectionGeneration: target.connectionGeneration,
    identityId: verified.ownerNanoHostIdentityId,
    targetId,
    physicalConnection,
    onClose: async (closed) => {
      if (closed.closedGeneration === null) {
        return;
      }
      const closeIdentity: ExactCloseIdentity = {
        originalOccurrenceKey:
          closed.originalOccurrenceKey ??
          formatCloseOccurrenceKey({
            form: 'session-close',
            targetId,
            generation: closed.closedGeneration,
            id: randomUUID(),
          }),
        closedGeneration: closed.closedGeneration,
        observedAuthorityGeneration: closed.authoritativeGeneration,
        entry: 'session-close',
      };
      await storage.close(
        {
          authoritativeGeneration: closed.authoritativeGeneration,
          closedGeneration: closed.closedGeneration,
          observedAt: new Date().toISOString(),
          targetId,
        },
        closeIdentity
      );
    },
  });

  if (session.role !== 'authoritative' && session.role !== 'candidate') {
    await closeAllocated();
    return { ok: false, reason: 'rejected' };
  }

  finishAllocationPublication?.();
  const { predecessor } = session;
  if (predecessor && !(await nanoHostConnectionAnswers(predecessor as Http2Session))) {
    (predecessor as Http2Session).destroy();
    // The place is free at once. The close event joins the same publication and reports its failure.
    void (async () => authority.closePhysicalConnection(predecessor))().catch(() => {});
  }
  const mayCarryWork = authority.mayCarryWork(physicalConnection);

  return {
    ok: true,
    tokenId: verified.tokenId,
    identityId: verified.ownerNanoHostIdentityId,
    deploymentId: verified.deploymentId,
    connectionGeneration: session.connectionGeneration,
    role: mayCarryWork ? 'authoritative' : 'candidate',
    mayCarryWork,
  };
}
