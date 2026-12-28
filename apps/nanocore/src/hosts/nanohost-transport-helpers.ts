import type {
  CoreWriteClassifiedOutcome,
  RouteOutcomeProjection as CoreWriteRouteProjection,
} from '../storage/core-write-outcomes.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { readNanoHostFencingTargetOffMain } from './nanohost-lifecycle.js';
import type {
  AdmittedNanoHostTransportStorage,
  TargetPublicationBarrierController,
} from './nanohost-transport-owner.js';
import {
  type ExactCloseIdentity,
  formatCloseOccurrenceKey,
  type HostTenureBinding,
  type TargetPublicationBarrier,
  type TargetPublicationToken,
} from './nanohost-transport-utils.js';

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
  readonly physicalConnection: object;
  readonly role: string;
}

export function createNanoHostSessionAuthorityExtensions<RecordType extends SessionRecordLike>(
  sessions: ReadonlyMap<string, RecordType>,
  sessionsByConnection: WeakMap<object, RecordType>
) {
  let publicationBarrier: TargetPublicationBarrier | undefined;
  let lastAuthoritativeClosedAtMs: number | null = null;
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
    noteAuthoritativeDisconnected(): void {
      lastAuthoritativeClosedAtMs = performance.now();
    },
    methods: {
      lastDisconnectedAtMs(): number | null {
        return lastAuthoritativeClosedAtMs;
      },
      authoritativeConnection(identityId: string): object | null {
        for (const record of sessions.values())
          if (record.role === 'authoritative' && record.identityId === identityId)
            return record.physicalConnection;
        return null;
      },
      connectionId(physicalConnection: object): string | null {
        return sessionsByConnection.get(physicalConnection)?.connectionId ?? null;
      },
      sessionIdentity(physicalConnection: object): {
        readonly identityId: string;
        readonly targetId: string;
        readonly deploymentId: string;
      } | null {
        const record = sessionsByConnection.get(physicalConnection);
        if (!record) return null;
        return {
          identityId: record.identityId,
          targetId: record.targetId,
          deploymentId: record.deploymentId,
        };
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
