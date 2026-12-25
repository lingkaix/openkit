import type { Http2Session } from 'node:http2';

/** How long the working connection has to answer when another one asks for its place. */
const ANSWER_LIMIT_MS = 2_000;

/** Native HTTP/2 sessions created by the Node server accept path. */
const nativePhysicalConnections = new WeakMap<object, boolean>();

/** Connections on which the other end gave no sign of life. */
const silentConnections = new WeakSet<object>();

/** The admission that runs now, for each owner of the connections. */
const admissions = new WeakMap<object, Promise<unknown>>();

/** Runs one admission after the other, so that two new connections cannot both find the place free. */
export function admitOneAtATime<Result>(
  owner: object,
  admit: () => Promise<Result>
): Promise<Result> {
  const admission = (admissions.get(owner) ?? Promise.resolve()).then(admit);
  admissions.set(
    owner,
    admission.catch(() => {})
  );
  return admission;
}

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

/** Whether nobody answered on this connection when Core asked, so that its end is no news of the Host. */
export const endedInSilence = (connection: object): boolean => silentConnections.has(connection);

/**
 * Asks the other end of a connection for a sign of life.
 *
 * A Host that lost its network comes back while its dead connection still looks open here.
 */
export function nanoHostConnectionAnswers(connection: Http2Session): Promise<boolean> {
  return new Promise((resolve) => {
    // After a stall of this process, an answer that already arrived is read before the limit counts.
    let silence: NodeJS.Immediate | undefined;
    const limit = setTimeout(() => {
      silence = setImmediate(() => {
        silentConnections.add(connection);
        resolve(false);
      });
    }, ANSWER_LIMIT_MS);
    const settle = (error: Error | null) => {
      clearTimeout(limit);
      clearImmediate(silence);
      if (error === null) silentConnections.delete(connection);
      resolve(error === null);
    };
    try {
      connection.ping(settle);
    } catch (error) {
      settle(error as Error);
    }
  });
}
