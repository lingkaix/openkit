import type { ControlNanoHostTransportInput } from './nanohost-transport-codecs.js';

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

/** Distinguishes audit-only transport writes (`refusal-audit` / `auditWritten: true`) from Native token mutations (D1-W4). */
export function isNanoHostTransportAuditInput(
  input: ControlNanoHostTransportInput
): input is Extract<
  ControlNanoHostTransportInput,
  { readonly kind: 'lifecycle-audit' | 'decommission-audit' }
> {
  return input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit';
}
