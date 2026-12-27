import { randomUUID } from 'node:crypto';
import type { Http2Session } from 'node:http2';
import { admitOneAtATime, nanoHostConnectionAnswers } from './nanohost-physical-connections.js';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  NanoHostRuntimeTargetRecord,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
} from './nanohost-runtime-target.js';
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';
import type { NanoHostTransportTokenRecord } from './nanohost-transport-token-store.js';
import { type ExactCloseIdentity, formatCloseOccurrenceKey } from './nanohost-transport-utils.js';

/** Tells whether a Host can have the place, and frees it from a connection that is dead without a word. */
async function placeIsFree(
  authority: NanoHostTransportSessionAuthority,
  identityId: string
): Promise<boolean> {
  const current = authority.authoritativeConnection(identityId) as Http2Session | null;
  if (!current) return true;
  if (await nanoHostConnectionAnswers(current)) return false;
  current.destroy();
  await authority.closePhysicalConnection(current);
  return true;
}

/** Storage adapter slice required after a transport token and physical connection are verified. */
interface AdmittedTransportAllocationStorage {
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

/**
 * Completes generation allocation, re-check, and session admission.
 *
 * A new generation ends the stored one, and a Host whose generation ended loses its Epoch and its Workers.
 * So the connection that works is asked first, and nothing is stored for a connection beside one that answers.
 */
export function completeAdmittedTransportAllocation(
  ...admission: Parameters<typeof takeFreePlace>
): ReturnType<typeof takeFreePlace> {
  const [, authority] = admission;
  return admitOneAtATime(authority, () => takeFreePlace(...admission));
}

async function takeFreePlace(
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
    }
  | { readonly ok: false; readonly reason: 'rejected' | 'host_connected' }
> {
  const connectionClosed = () => connection.destroyed || connection.closed;
  if (!(await placeIsFree(authority, verified.ownerNanoHostIdentityId))) {
    return { ok: false, reason: 'host_connected' };
  }
  if (connectionClosed()) return { ok: false, reason: 'rejected' };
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
    deploymentId: verified.deploymentId,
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

  if (session.role !== 'authoritative') {
    await closeAllocated();
    return { ok: false, reason: 'rejected' };
  }

  finishAllocationPublication?.();
  return {
    ok: true,
    tokenId: verified.tokenId,
    identityId: verified.ownerNanoHostIdentityId,
    deploymentId: verified.deploymentId,
    connectionGeneration: session.connectionGeneration,
  };
}
