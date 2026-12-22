import type { CoreDb } from '../storage/db.js';
import type {
  ControlAccessTokenLifecycle,
  ControlAccessTokenLifecycleResult,
} from './access-token-lifecycle-codecs.js';
import { applyControlAccessTokenLifecycleInTx, createCoreDbWriteTxAdapter } from './identity-tx.js';

/** Direct CoreDb wrapper delegating to the single-owner Identity transaction helper. */
export function applyControlAccessTokenLifecycle(
  coreDb: CoreDb,
  input: ControlAccessTokenLifecycle,
  verifiedOwnerWorkspaceIds?: readonly string[]
): ControlAccessTokenLifecycleResult {
  if (coreDb.scope !== 'core' || !coreDb.sqlite.inTransaction) {
    throw new Error('Access token lifecycle mutation requires an open Core transaction.');
  }
  return applyControlAccessTokenLifecycleInTx(createCoreDbWriteTxAdapter(coreDb), input, {
    verifiedOwnerWorkspaceIds,
  });
}
