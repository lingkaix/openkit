import type { StorageReadTx } from '../storage/core-write-operation-table.js';

/*
 * The Audit events of the decision that a Host never comes back.
 *
 * The decision changes the store of the Host, and Core cannot write both stores in one step. So the Core
 * store keeps the request before it and the outcome after it (A-FLT-63). At most one request for a Host
 * is without an outcome, and the outcome belongs to that one.
 */

/** The Audit action of a request to fence a Host. Its outcome is not known in this event. */
export const FENCE_REQUEST_ACTION = 'nanohost.fence-request';
/** The Audit action of the outcome of such a request. */
export const FENCE_OUTCOME_ACTION = 'nanohost.fence';

/** The Audit resource of one Host. */
export const hostResource = (hostId: string): string => `nanohost:${hostId}`;

/**
 * Whether the Core store has the outcome that this Host is fenced. Nobody can take that back.
 *
 * An outcome that another release wrote proves nothing here. What needs this proof then stops for this Host,
 * and the work of the other Hosts goes on.
 */
export function isHostFenceRecorded(coreTx: StorageReadTx, hostId: string): boolean {
  const outcomes = coreTx.all<{ readonly version: number; readonly isFenced: 0 | 1 }>(
    `SELECT schema_version AS version, outcome = 'succeeded' AND error_code IS NULL AS isFenced
     FROM audit_events WHERE action = ? AND resource = ?`,
    FENCE_OUTCOME_ACTION,
    hostResource(hostId)
  );
  return (
    outcomes.every(({ version }) => version === 1) && outcomes.some(({ isFenced }) => isFenced)
  );
}
