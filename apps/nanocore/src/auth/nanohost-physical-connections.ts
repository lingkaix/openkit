import type { Http2Session } from 'node:http2';

/** How long an earlier connection has to answer when a newer one of the same Host waits. */
const ANSWER_LIMIT_MS = 2_000;

/** Native HTTP/2 sessions created by the Node server accept path. */
const nativePhysicalConnections = new WeakMap<object, boolean>();

/** Brands a native HTTP/2 session object on first accept if not already tracked. */
export function markNanoHostPhysicalConnection(session: object): void {
  if (!nativePhysicalConnections.has(session)) nativePhysicalConnections.set(session, true);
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
 * Asks the other end of a connection for a sign of life.
 *
 * A Host that lost its network comes back while its dead connection still looks open here.
 */
export function nanoHostConnectionAnswers(connection: Http2Session): Promise<boolean> {
  return new Promise((resolve) => {
    // After a stall of this process, an answer that already arrived is read before the limit counts.
    const limit = setTimeout(() => setImmediate(resolve, false), ANSWER_LIMIT_MS);
    const settle = (error: Error | null) => {
      clearTimeout(limit);
      resolve(error === null);
    };
    try {
      connection.ping(settle);
    } catch (error) {
      settle(error as Error);
    }
  });
}
