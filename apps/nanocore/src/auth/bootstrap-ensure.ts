import type { CoreDb } from '../storage/db.js';
import { createOpenKitAccessTokenSecret, hashOpenKitAccessTokenSecret } from './access-token.js';
import type { ServerBootstrapTokenIssue } from './bootstrap-token.js';
import { ensureServerBootstrapTokenOffMain } from './identity-storage.js';

/** Keeps the startup secret on Main until its Core storage write commits off-Main. */
export async function ensureServerBootstrapTokenForStartup(
  coreDb: Pick<CoreDb, 'dataRoot'>
): Promise<ServerBootstrapTokenIssue | null> {
  const token = createOpenKitAccessTokenSecret();
  const issued = await ensureServerBootstrapTokenOffMain(coreDb.dataRoot, {
    tokenHash: hashOpenKitAccessTokenSecret(token),
  });
  return issued ? { ...issued, token } : null;
}
