import { uuidBytes, uuidv5 } from '../lib/uuid.js';

/**
 * Allocates the Kernel app identity for one create request.
 *
 * @param workspaceId Owning Workspace id.
 * @param requestId Caller request id.
 * @returns Deterministic app UUID.
 */
export function allocateAppId(
  workspaceId: string,
  requestId: string,
  command: 'kernel.apps.create' | 'kernel.apps.instantiate' = 'kernel.apps.create'
): string {
  return uuidv5(`openkit:${command}:${workspaceId}:${requestId}`);
}

/**
 * Allocates one Kernel record identity for a create or batch entry.
 *
 * @param appId Owning app UUID.
 * @param requestId Caller request id.
 * @param entryIndex Standalone creates use 0; batch entries use their index.
 * @param kind The command that creates the record. Each command has request ids of its own.
 * @returns Deterministic record UUID.
 */
export function allocateRecordId(
  appId: string,
  requestId: string,
  entryIndex: number,
  kind: 'create' | 'batch' | 'action'
): string {
  const command = kind === 'action' ? 'action.call' : `kernel.records.${kind}`;
  return uuidv5(`${command}:${requestId}:${entryIndex}`, uuidBytes(appId));
}
