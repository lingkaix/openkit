import { sha256Hex } from '@openkit/protocol/digest';

/**
 * Returns the deterministic product-safe origin ref for one package-owned native thread.
 *
 * @param packageSnapshotId Package snapshot that owns the native thread.
 * @param nativeThreadId Backend-private native thread id.
 * @returns Product-safe runtime origin ref.
 */
export function createWorkerRuntimeOriginRef(
  packageSnapshotId: string,
  nativeThreadId: string
): string {
  return `rto_${sha256Hex(`${packageSnapshotId}:${nativeThreadId}`).slice(0, 24)}`;
}
