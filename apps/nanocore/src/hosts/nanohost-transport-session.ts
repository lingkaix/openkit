/**
 * NanoHost transport session authority.
 *
 * Owns the process-local connection of one configured NanoHost identity: at most
 * one connection carries work, and it carries none after it is fenced or closed.
 */

import { randomUUID } from 'node:crypto';
import { Http2ServerRequest } from 'node:http2';
import { createNanoHostSessionAuthorityExtensions } from './nanohost-transport-helpers.js';
import type { HostTenureBinding, TargetPublicationBarrier } from './nanohost-transport-utils.js';

/** Role of one connection generation for a NanoHost identity. */
export type NanoHostTransportSessionRole = 'authoritative' | 'fenced' | 'rejected';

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
  /** Generation that carries work after this close, when one exists. */
  readonly authoritativeGeneration: number | null;
  /** Process-local connection identifier revoked synchronously before close publication (W4/W7). */
  readonly connectionId?: string | null;
  /** Original close occurrence key handed to the publication barrier before waiting (W7). */
  readonly originalOccurrenceKey?: string | null;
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
   * @returns The closed generation, and the one that carries work now.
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
   * Reads the authenticated identity, target, and deployment bound to one physical connection.
   *
   * @param physicalConnection Physical connection identity to inspect.
   * @returns Bound session identity tuple, or null when the connection is unknown.
   */
  sessionIdentity?(physicalConnection: object): {
    readonly identityId: string;
    readonly targetId: string;
    readonly deploymentId: string;
  } | null;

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

  /** Returns the open connection that carries the work of an identity, or null when none does. */
  authoritativeConnection(identityId: string): object | null;

  /**
   * Fences the current authoritative generation.
   *
   * Used by revocation, expiry, and decommission so live authoritative work is
   * denied immediately.
   *
   * @param identityId Configured NanoHost identity id.
   */
  fenceAuthoritative(identityId: string): void;

  /**
   * Monotonic timestamp (`performance.now()`) when the most recent authoritative Host connection
   * disconnected or was fenced, or `null` when no authoritative connection has closed in this process.
   */
  lastDisconnectedAtMs?(): number | null;
}

/** Mutable record for one identity and connection generation. */
interface SessionRecord {
  readonly identityId: string;
  readonly connectionGeneration: number;
  readonly connectionId: string;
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

import {
  consumeNanoHostPhysicalConnectionAdmission,
  hasConsumedNanoHostPhysicalAdmission,
  isNanoHostPhysicalConnectionContext,
  markNanoHostPhysicalConnection,
} from './nanohost-physical-connections.js';

export {
  consumeNanoHostPhysicalConnectionAdmission,
  hasConsumedNanoHostPhysicalAdmission,
  isNanoHostPhysicalConnectionContext,
};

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
  markNanoHostPhysicalConnection(session);
  return session;
}

/**
 * Creates the NanoHost transport session authority store.
 *
 * Enforces at most one authoritative connection generation per configured
 * NanoHost identity. A connection beside a working one is rejected.
 *
 * @returns Session authority store.
 */
export function createNanoHostTransportSessionAuthority(): NanoHostTransportSessionAuthority {
  const sessions = new Map<string, SessionRecord>();
  const sessionsByConnection = new WeakMap<object, SessionRecord>();
  const authoritativeByIdentity = new Map<string, number>();
  const extensions = createNanoHostSessionAuthorityExtensions(sessions, sessionsByConnection);
  const { revokeRecordSynchronously } = extensions;

  /** Fences one exact connection and tells which generation carries work after it. */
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
    record.role = 'fenced';
    if (authoritativeByIdentity.get(record.identityId) === record.connectionGeneration) {
      authoritativeByIdentity.delete(record.identityId);
      extensions.noteAuthoritativeDisconnected();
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
      const rejected = (): NanoHostTransportSessionAdmission => ({
        connectionGeneration: input.connectionGeneration,
        identityId: input.identityId,
        role: 'rejected',
      });
      if (
        !isNanoHostPhysicalConnectionContext(input.physicalConnection) ||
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
      if (authoritative !== undefined || sameOrNewerGenerationWasSeen) {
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
        role: 'authoritative',
      });
      sessionsByConnection.set(input.physicalConnection, record);
      authoritativeByIdentity.set(input.identityId, input.connectionGeneration);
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

    ...extensions.methods,

    fenceAuthoritative(identityId) {
      const authoritative = authoritativeByIdentity.get(identityId);
      if (authoritative === undefined) return;
      const record = sessions.get(sessionKey(identityId, authoritative));
      if (record !== undefined) {
        record.role = 'fenced';
      }
      authoritativeByIdentity.delete(identityId);
      extensions.noteAuthoritativeDisconnected();
      if (record !== undefined) {
        revokeRecordSynchronously(record, null);
      }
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
