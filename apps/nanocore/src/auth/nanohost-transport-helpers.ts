import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type {
  CoreWriteClassifiedOutcome,
  RouteOutcomeProjection as CoreWriteRouteProjection,
  ExactCloseIdentity,
  HostTenureBinding,
  TargetPublicationBarrier,
  TargetPublicationToken,
} from '../storage/core-write-ports.js';
import { deadlineFromTimeoutMs, formatCloseOccurrenceKey } from '../storage/core-write-ports.js';
import type { CoreDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import type {
  AdmittedNanoHostTransportStorage,
  TargetPublicationBarrierController,
} from '../storage/nanohost-transport-owner.js';
import {
  getNanoHostTransportTokenRecord,
  type NanoHostTransportTokenRecord,
} from './nanohost-transport-token-store.js';

export type NanoHostFencingStorage = CoreDb | AdmittedNanoHostTransportStorage;

const FENCING_READ_TIMEOUT_MS = 10_000;

function readFencingStorageHelper<Value>(
  storage: NanoHostFencingStorage,
  read: (owner: { readonly sqlite: CoreDb['sqlite'] }) => Value
): Value {
  if (!('owner' in storage))
    return requireNanoHostObservation(storage, (sqlite) => read({ sqlite }));
  const result = storage.owner.read((sqlite) => read({ sqlite }));
  if (result.state !== 'ready') throw new Error('NanoHost transport storage is unavailable.');
  return result.value;
}

export async function readFencingTarget(
  storage: NanoHostFencingStorage,
  identityId: string
): Promise<{ readonly connectionGeneration: number; readonly targetId: string } | undefined> {
  if ('owner' in storage && storage.v2) {
    const observed = await storage.v2.readNanoHostSnapshot(
      'nanohost.runtime-target',
      { targetId: identityId },
      deadlineFromTimeoutMs(FENCING_READ_TIMEOUT_MS)
    );
    if (observed.state === 'proved-absent') return undefined;
    if (observed.state !== 'value') throw new Error('NanoHost transport storage is unavailable.');
    return observed.value && observed.value.identityId === identityId
      ? {
          targetId: observed.value.targetId,
          connectionGeneration: observed.value.connectionGeneration,
        }
      : undefined;
  }
  return readFencingStorageHelper(storage, ({ sqlite }) =>
    drizzle(sqlite).get<{ readonly connectionGeneration: number; readonly targetId: string }>(sql`
      SELECT target_id AS targetId, connection_generation AS connectionGeneration
      FROM nanohost_runtime_targets WHERE identity_id = ${identityId}
    `)
  );
}

export async function readFencingToken(
  storage: NanoHostFencingStorage,
  tokenId: string
): Promise<NanoHostTransportTokenRecord | null> {
  if ('owner' in storage && storage.v2) {
    const observed = await storage.v2.readNanoHostSnapshot(
      'nanohost.transport-token',
      { mode: 'by-id', tokenId },
      deadlineFromTimeoutMs(FENCING_READ_TIMEOUT_MS)
    );
    if (observed.state === 'proved-absent') return null;
    if (observed.state !== 'value') throw new Error('NanoHost transport storage is unavailable.');
    return observed.value;
  }
  return readFencingStorageHelper(storage, (owner) =>
    getNanoHostTransportTokenRecord(owner, tokenId)
  );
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
