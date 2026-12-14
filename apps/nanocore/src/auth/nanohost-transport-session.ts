/**
 * NanoHost transport session authority and predecessor fencing.
 *
 * Owns process-local connection-generation admission for one configured
 * NanoHost identity: at most one authoritative generation, successor work
 * blocked until the predecessor is fenced, and late predecessor rejection
 * after fencing. Also exposes the non-loopback bind TLS requirement policy
 * consumed by the real listener owner in `index.ts` (Unit 2).
 */

import { randomUUID } from 'node:crypto';
import { Http2ServerRequest } from 'node:http2';

import type { OpenKitNanoHostConfig } from '@openkit/config-schema';

import type {
  ExactCloseIdentity,
  TargetPublicationBarrier,
} from '../storage/core-write-publication.js';
import type { HostTenureBinding } from '../storage/core-write-tenure.js';
import { isLoopbackHost } from './loopback-host.js';

/** Role of one connection generation for a NanoHost identity. */
export type NanoHostTransportSessionRole = 'authoritative' | 'candidate' | 'fenced' | 'rejected';

/** One admitted NanoHost physical connection result. */
export interface NanoHostTransportSessionAdmission {
  /** Configured NanoHost identity id. */
  readonly identityId: string;
  /** Authority-allocated connection generation. */
  readonly connectionGeneration: number;
  /** Current authority role for this generation. */
  readonly role: NanoHostTransportSessionRole;
}

/** Result of closing one bound physical connection. */
export interface NanoHostTransportPhysicalConnectionCloseResult {
  /** Configured NanoHost identity id, or null for an unknown connection. */
  readonly identityId: string | null;
  /** Closed generation, or null for an unknown connection. */
  readonly closedGeneration: number | null;
  /** Promoted successor generation, when one exists. */
  readonly authoritativeGeneration: number | null;
  /** Process-local connection identifier revoked synchronously before close publication (W4/W7). */
  readonly connectionId?: string | null;
  /** Original close occurrence key handed to the publication barrier before waiting (W7). */
  readonly originalOccurrenceKey?: string | null;
}

/** Resolved dedicated NanoHost native HTTP/2 listener. */
export interface NanoHostTransportListener {
  /** Local hostname passed to the native listener. */
  readonly hostname: string;
  /** Local TCP port passed to the native listener. */
  readonly port: number;
  /** Whether the listener requires server-authenticated TLS. */
  readonly secure: boolean;
}

/** Input for binding one authority-allocated generation to a physical connection. */
export interface AdmitNanoHostTransportSessionInput {
  /** Configured NanoHost identity id. */
  readonly identityId: string;
  /** Authority-allocated durable connection generation. */
  readonly connectionGeneration: number;
  /** Opaque native HTTP/2 physical connection identity. */
  readonly physicalConnection: object;
  /** Optional durable RuntimeTarget id bound to this session for publication barrier fencing (W7). */
  readonly targetId?: string;
  /** Optional deployment id bound to this session for 7-tuple Host tenure revocation (D1-W5). */
  readonly deploymentId?: string;
  /** Optional explicit process-local connection identifier (defaults to a fresh UUID). */
  readonly connectionId?: string;
  /** Persists the exact close result after process-local fencing. */
  readonly onClose?: (
    result: NanoHostTransportPhysicalConnectionCloseResult
  ) => void | Promise<void>;
}

/**
 * Process-local NanoHost transport session authority store.
 */
export interface NanoHostTransportSessionAuthority {
  /**
   * Binds an allocated generation to one native physical connection.
   *
   * @param input Allocated identity, generation, and native connection.
   * @returns Admission describing the bound role for that generation.
   */
  admit(input: AdmitNanoHostTransportSessionInput): NanoHostTransportSessionAdmission;

  /**
   * Closes and fences one exact bound physical connection.
   *
   * @param physicalConnection Native connection identity observed closed by the server.
   * @returns Closed and promoted generation facts.
   */
  /** Fences and destroys bound sessions, then joins durable close publication before writer shutdown. */
  closeAllPhysicalConnections(): Promise<void>;

  closePhysicalConnection(
    physicalConnection: object
  ):
    | NanoHostTransportPhysicalConnectionCloseResult
    | Promise<NanoHostTransportPhysicalConnectionCloseResult>;

  /**
   * Reads the generation already bound to one physical connection.
   *
   * @param physicalConnection Physical connection identity to inspect.
   * @returns Bound generation, or null when the connection is unknown.
   */
  connectionGeneration(physicalConnection: object): number | null;

  /**
   * Reads the process-local connection identifier bound to one physical connection (D1-W5).
   *
   * @param physicalConnection Physical connection identity to inspect.
   * @returns Bound `connectionId`, or null when the connection is unknown.
   */
  connectionId?(physicalConnection: object): string | null;

  /**
   * Binds the shared per-target publication barrier so close and fence events synchronously
   * revoke the connection's `connectionId` before any async close publication (W4, W7, D1-W5).
   */
  bindPublicationBarrier?(barrier: TargetPublicationBarrier): void;

  /**
   * Attaches the full durable target tenure metadata (targetId, deploymentId, physicalEpoch, receiptStoreId)
   * to an already admitted physical connection and returns its complete 7-tuple `HostTenureBinding`.
   */
  bindSessionTargetTenure?(
    physicalConnection: object,
    tenure: {
      readonly targetId: string;
      readonly deploymentId: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
    }
  ): HostTenureBinding | null;

  /**
   * Records that the predecessor generation is fenced for one identity.
   *
   * @param identityId Configured NanoHost identity id.
   * @param predecessorGeneration Generation that must no longer carry work.
   */
  fencePredecessor(identityId: string, predecessorGeneration: number): void;

  /**
   * Returns whether the exact physical connection may carry work.
   *
   * @param physicalConnection Physical connection identity to evaluate.
   * @returns True only for the current authoritative generation.
   */
  mayCarryWork(physicalConnection: object): boolean;

  /**
   * Returns the sole authoritative connection generation for an identity.
   *
   * @param identityId Configured NanoHost identity id.
   * @returns Authoritative generation, or null when none is authoritative.
   */
  authoritativeGeneration(identityId: string): number | null;

  /**
   * Fences the current authoritative generation without promoting a successor.
   *
   * Used by revocation, expiry, and decommission so live authoritative work is
   * denied immediately. Pending candidates are discarded.
   *
   * @param identityId Configured NanoHost identity id.
   */
  fenceAuthoritative(identityId: string): void;

  /**
   * Discards a pending non-authoritative successor candidate without fencing
   * the current authoritative generation.
   *
   * Used by rotation abort after the successor Token and slot are cleared.
   *
   * @param identityId Configured NanoHost identity id.
   */
  discardPendingSuccessor(identityId: string): void;
}

/** Mutable record for one identity and connection generation. */
interface SessionRecord {
  readonly identityId: string;
  readonly connectionGeneration: number;
  readonly connectionId: string;
  readonly predecessorGeneration: number | null;
  readonly physicalConnection: object;
  targetId: string;
  deploymentId: string;
  physicalEpoch: string;
  receiptStoreId: string;
  revokedSynchronously: boolean;
  closeOccurrenceKey: string | null;
  role: NanoHostTransportSessionRole;
  onClose?: AdmitNanoHostTransportSessionInput['onClose'];
}

/** Native HTTP/2 sessions created by the Node server accept path. */
const nativePhysicalConnections = new WeakMap<object, boolean>();

/**
 * Reads and brands the opaque physical connection from a native H2 request context.
 *
 * Synthetic Fetch requests and non-H2 incoming requests have no admissible
 * connection identity. The returned Node session object is process-local and
 * cannot be serialized or supplied by request content.
 *
 * @param incoming Native request supplied by the Hono Node adapter.
 * @returns Opaque accepted H2 session identity, or null when context is absent.
 */
export function readNanoHostPhysicalConnectionContext(incoming: unknown): object | null {
  if (!(incoming instanceof Http2ServerRequest)) {
    return null;
  }
  const session = incoming.stream.session;
  if (!session || session.destroyed) {
    return null;
  }
  if (!nativePhysicalConnections.has(session)) nativePhysicalConnections.set(session, true);
  return session;
}

/**
 * Returns whether a value came from the native HTTP/2 accept context.
 *
 * @param physicalConnection Candidate physical connection value.
 * @returns True only for a server-created, process-local H2 session identity.
 */
export function isNanoHostPhysicalConnectionContext(physicalConnection: object): boolean {
  return nativePhysicalConnections.has(physicalConnection);
}

/** Checks that the real connection has already entered its single allocation producer. */
export function hasConsumedNanoHostPhysicalAdmission(connection: object): boolean {
  return nativePhysicalConnections.get(connection) === false;
}

/** Consumes existing native eligibility before the allocation await; an unknown outcome requires a fresh connection. */
export function consumeNanoHostPhysicalConnectionAdmission(connection: object): boolean {
  if (nativePhysicalConnections.get(connection) !== true) return false;
  nativePhysicalConnections.set(connection, false);
  return true;
}

/**
 * Creates the NanoHost transport session authority store.
 *
 * Enforces exactly one authoritative connection generation per configured
 * NanoHost identity. A successor is admitted as a non-authoritative candidate
 * and may carry work only after `fencePredecessor` proves the predecessor is
 * fenced.
 *
 * @returns Session authority store.
 */
export function createNanoHostTransportSessionAuthority(): NanoHostTransportSessionAuthority {
  const sessions = new Map<string, SessionRecord>();
  const sessionsByConnection = new WeakMap<object, SessionRecord>();
  const authoritativeByIdentity = new Map<string, number>();
  const pendingSuccessorByIdentity = new Map<string, number>();
  let publicationBarrier: TargetPublicationBarrier | undefined;

  const toTenureBinding = (record: SessionRecord): HostTenureBinding => ({
    targetId: record.targetId,
    deploymentId: record.deploymentId,
    identityId: record.identityId,
    physicalEpoch: record.physicalEpoch,
    connectionGeneration: record.connectionGeneration,
    connectionId: record.connectionId,
    receiptStoreId: record.receiptStoreId,
  });

  /** Synchronously revokes the session connectionId in Main before any async close/wait (W4, W7, D1-W5). */
  const revokeRecordSynchronously = (
    record: SessionRecord,
    observedAuthorityGeneration: number | null,
    entry: ExactCloseIdentity['entry'] = 'session-close'
  ): string => {
    const originalOccurrenceKey =
      record.closeOccurrenceKey ??
      `${entry}:${record.targetId}:${record.connectionGeneration}:${record.connectionId}`;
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

  /** Fences a predecessor and promotes only its exact pending successor. */
  const fenceAndPromote = (identityId: string, predecessorGeneration: number): number | null => {
    const predecessor = sessions.get(sessionKey(identityId, predecessorGeneration));
    if (predecessor === undefined) {
      return authoritativeByIdentity.get(identityId) ?? null;
    }
    predecessor.role = 'fenced';
    if (authoritativeByIdentity.get(identityId) === predecessorGeneration) {
      authoritativeByIdentity.delete(identityId);
    }
    const successorGeneration = pendingSuccessorByIdentity.get(identityId);
    if (successorGeneration === undefined) {
      const nextAuthority = authoritativeByIdentity.get(identityId) ?? null;
      revokeRecordSynchronously(predecessor, nextAuthority);
      return nextAuthority;
    }
    const successor = sessions.get(sessionKey(identityId, successorGeneration));
    if (
      successor === undefined ||
      successor.role !== 'candidate' ||
      successor.predecessorGeneration !== predecessorGeneration
    ) {
      const nextAuthority = authoritativeByIdentity.get(identityId) ?? null;
      revokeRecordSynchronously(predecessor, nextAuthority);
      return nextAuthority;
    }
    successor.role = 'authoritative';
    authoritativeByIdentity.set(identityId, successorGeneration);
    pendingSuccessorByIdentity.delete(identityId);
    revokeRecordSynchronously(predecessor, successorGeneration);
    return successorGeneration;
  };

  /** Closes one exact connection and applies predecessor promotion. */
  const closePhysicalConnection = (
    physicalConnection: object
  ): NanoHostTransportPhysicalConnectionCloseResult => {
    const record = sessionsByConnection.get(physicalConnection);
    if (!record) {
      return {
        authoritativeGeneration: null,
        closedGeneration: null,
        identityId: null,
        connectionId: null,
        originalOccurrenceKey: null,
      };
    }
    if (record.role === 'fenced' || record.role === 'rejected') {
      const authoritativeGeneration = authoritativeByIdentity.get(record.identityId) ?? null;
      const originalOccurrenceKey = revokeRecordSynchronously(record, authoritativeGeneration);
      return {
        authoritativeGeneration,
        closedGeneration: record.connectionGeneration,
        identityId: record.identityId,
        connectionId: record.connectionId,
        originalOccurrenceKey,
      };
    }
    if (record.role === 'candidate') {
      record.role = 'fenced';
      if (pendingSuccessorByIdentity.get(record.identityId) === record.connectionGeneration) {
        pendingSuccessorByIdentity.delete(record.identityId);
      }
      const authoritativeGeneration = authoritativeByIdentity.get(record.identityId) ?? null;
      const originalOccurrenceKey = revokeRecordSynchronously(record, authoritativeGeneration);
      return {
        authoritativeGeneration,
        closedGeneration: record.connectionGeneration,
        identityId: record.identityId,
        connectionId: record.connectionId,
        originalOccurrenceKey,
      };
    }
    const authoritativeGeneration = fenceAndPromote(record.identityId, record.connectionGeneration);
    const originalOccurrenceKey = revokeRecordSynchronously(record, authoritativeGeneration);
    return {
      authoritativeGeneration,
      closedGeneration: record.connectionGeneration,
      identityId: record.identityId,
      connectionId: record.connectionId,
      originalOccurrenceKey,
    };
  };

  /** Joins the bound close publication without retry; physical fencing remains synchronous. */
  const closeAndPublish = (physicalConnection: object) => {
    const result = closePhysicalConnection(physicalConnection);
    const record = sessionsByConnection.get(physicalConnection);
    const publish = record?.onClose;
    if (!publish) return result;
    // The existing bound callback joins the same accepted producer. A failed or unknown
    // publication remains a failure on later closes; it never becomes an implicit retry.
    try {
      const publication = publish(result);
      if (!(publication instanceof Promise)) {
        delete record.onClose;
        return result;
      }
      record.onClose = () => publication;
      return publication.then(
        () => {
          delete record.onClose;
          return result;
        },
        (error: unknown) => {
          record.onClose = () => {
            throw error;
          };
          throw error;
        }
      );
    } catch (error) {
      record.onClose = () => {
        throw error;
      };
      throw error;
    }
  };

  return {
    admit(input) {
      const authoritative = authoritativeByIdentity.get(input.identityId);
      const predecessorGeneration = authoritative ?? null;
      const rejected = (): NanoHostTransportSessionAdmission => ({
        connectionGeneration: input.connectionGeneration,
        identityId: input.identityId,
        role: 'rejected',
      });
      if (
        !nativePhysicalConnections.has(input.physicalConnection) ||
        sessionsByConnection.has(input.physicalConnection) ||
        !Number.isSafeInteger(input.connectionGeneration) ||
        input.connectionGeneration < 1
      ) {
        return rejected();
      }
      const key = sessionKey(input.identityId, input.connectionGeneration);
      const sameOrNewerGenerationWasSeen = [...sessions.values()].some(
        (session) =>
          session.identityId === input.identityId &&
          session.connectionGeneration >= input.connectionGeneration
      );
      if (sameOrNewerGenerationWasSeen || sessions.has(key)) {
        return rejected();
      }
      if (authoritative !== undefined && input.connectionGeneration <= authoritative) {
        return rejected();
      }
      const pending = pendingSuccessorByIdentity.get(input.identityId);
      if (pending !== undefined) {
        return rejected();
      }
      const record = storeSession(sessions, key, {
        identityId: input.identityId,
        connectionGeneration: input.connectionGeneration,
        connectionId: input.connectionId ?? randomUUID(),
        physicalConnection: input.physicalConnection,
        targetId: input.targetId ?? input.identityId,
        deploymentId: input.deploymentId ?? '',
        physicalEpoch: '',
        receiptStoreId: '',
        revokedSynchronously: false,
        closeOccurrenceKey: null,
        onClose: input.onClose,
        predecessorGeneration,
        role: authoritative === undefined ? 'authoritative' : 'candidate',
      });
      sessionsByConnection.set(input.physicalConnection, record);
      if (record.role === 'authoritative') {
        authoritativeByIdentity.set(input.identityId, input.connectionGeneration);
      } else {
        pendingSuccessorByIdentity.set(input.identityId, input.connectionGeneration);
      }
      const connection = input.physicalConnection as {
        once(event: 'close', listener: () => void): unknown;
      };
      connection.once('close', async () => {
        try {
          // The EventEmitter cannot join a rejected Promise. Keep the failure in the existing
          // bound callback for explicit owner joins and report it at this event boundary.
          await closeAndPublish(input.physicalConnection);
        } catch (error) {
          console.error('NanoHost physical close publication failed.', error);
        }
      });
      return toAdmission(record);
    },

    closePhysicalConnection: closeAndPublish,

    async closeAllPhysicalConnections() {
      const outcomes = await Promise.allSettled(
        [...sessions.values()].map(async (record) => {
          try {
            // Fence and close the socket before awaiting durable publication.
            // In-flight Harness polls see a transport close and can retry.
            return closeAndPublish(record.physicalConnection);
          } finally {
            (record.physicalConnection as { destroy(): void }).destroy();
          }
        })
      );
      const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
      if (failures.length)
        throw new AggregateError(
          failures.map((outcome) => outcome.reason),
          'NanoHost physical close publication failed.'
        );
    },

    connectionGeneration(physicalConnection) {
      return sessionsByConnection.get(physicalConnection)?.connectionGeneration ?? null;
    },

    connectionId(physicalConnection) {
      return sessionsByConnection.get(physicalConnection)?.connectionId ?? null;
    },

    bindPublicationBarrier(barrier) {
      publicationBarrier = barrier;
    },

    bindSessionTargetTenure(physicalConnection, tenure) {
      const record = sessionsByConnection.get(physicalConnection);
      if (!record) return null;
      record.targetId = tenure.targetId;
      record.deploymentId = tenure.deploymentId;
      record.physicalEpoch = tenure.physicalEpoch;
      record.receiptStoreId = tenure.receiptStoreId;
      return toTenureBinding(record);
    },

    fencePredecessor(identityId, predecessorGeneration) {
      fenceAndPromote(identityId, predecessorGeneration);
    },

    fenceAuthoritative(identityId) {
      const authoritative = authoritativeByIdentity.get(identityId);
      if (authoritative === undefined) {
        pendingSuccessorByIdentity.delete(identityId);
        return;
      }

      const record = sessions.get(sessionKey(identityId, authoritative));
      if (record !== undefined) {
        record.role = 'fenced';
      }
      authoritativeByIdentity.delete(identityId);
      pendingSuccessorByIdentity.delete(identityId);
      if (record !== undefined) {
        revokeRecordSynchronously(record, null);
      }
    },

    discardPendingSuccessor(identityId) {
      const pending = pendingSuccessorByIdentity.get(identityId);
      if (pending === undefined) {
        return;
      }
      const record = sessions.get(sessionKey(identityId, pending));
      if (record !== undefined && record.role === 'candidate') {
        record.role = 'rejected';
      }
      pendingSuccessorByIdentity.delete(identityId);
    },

    mayCarryWork(physicalConnection) {
      const record = sessionsByConnection.get(physicalConnection);
      return Boolean(
        record &&
          record.role === 'authoritative' &&
          authoritativeByIdentity.get(record.identityId) === record.connectionGeneration
      );
    },

    authoritativeGeneration(identityId) {
      return authoritativeByIdentity.get(identityId) ?? null;
    },
  };
}

/**
 * Returns whether a NanoCore bind host requires server-authenticated TLS for
 * the NanoHost transport boundary.
 *
 * Non-loopback binds require server-authenticated TLS. Exact same-host
 * loopback is the only plaintext exception. Listener application of this
 * policy belongs to `index.ts` (Unit 2).
 *
 * @param bindHost Resolved NanoCore bind host.
 * @returns True when server-authenticated TLS is required.
 */
export function bindRequiresServerAuthenticatedTls(bindHost: string): boolean {
  return !isLoopbackHost(bindHost);
}

/**
 * Resolves the dedicated native HTTP/2 listener from authored NanoHost config.
 *
 * Plaintext is admitted only when both the local bind and advertised
 * rendezvous are loopback. The App listener has no fallback authority.
 *
 * @param config Optional configured NanoHost deployment.
 * @param appPort Resolved App listener port.
 * @returns Dedicated listener or null when NanoHost is not configured.
 * @throws Error when plaintext would cross a non-loopback boundary.
 */
export function resolveNanoHostTransportListener(
  config: OpenKitNanoHostConfig | undefined,
  appPort: number
): NanoHostTransportListener | null {
  if (!config) {
    return null;
  }
  if (config.bind.port === appPort) {
    throw new Error('App and NanoHost listeners must use distinct TCP ports.');
  }

  const rendezvous = new URL(config.rendezvousUrl);
  const hostname = config.bind.host.replace(/^\[(.*)\]$/u, '$1');
  const secure = rendezvous.protocol === 'https:';
  if (!secure && (!isLoopbackHost(hostname) || !isLoopbackHost(rendezvous.hostname))) {
    throw new Error('Plaintext NanoHost HTTP/2 requires loopback listener and rendezvous hosts.');
  }

  return { hostname, port: config.bind.port, secure };
}

/**
 * Builds the map key for one identity and connection generation.
 *
 * @param identityId NanoHost identity id.
 * @param connectionGeneration Connection generation.
 * @returns Stable map key.
 */
function sessionKey(identityId: string, connectionGeneration: number): string {
  return `${identityId}:${connectionGeneration}`;
}

/**
 * Stores one session record and returns it.
 *
 * @param sessions Session map.
 * @param key Map key.
 * @param record Session record to store.
 * @returns Stored record.
 */
function storeSession(
  sessions: Map<string, SessionRecord>,
  key: string,
  record: SessionRecord
): SessionRecord {
  sessions.set(key, record);
  return record;
}

/**
 * Projects a mutable session record to an immutable admission result.
 *
 * @param record Session record.
 * @returns Admission snapshot for the caller.
 */
function toAdmission(record: SessionRecord): NanoHostTransportSessionAdmission {
  return {
    identityId: record.identityId,
    connectionGeneration: record.connectionGeneration,
    role: record.role,
  };
}
