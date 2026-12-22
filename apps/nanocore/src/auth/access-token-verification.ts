import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { CoreDb } from '../storage/db.js';
import { hashOpenKitAccessTokenSecret, isOpenKitAccessTokenSecret } from './access-token.js';
import type { VerifiedOpenKitAccessTokenRecord } from './access-token-store.js';
import { verifyOpenKitAccessTokenOffMain } from './identity-storage.js';

/**
 * Verifies one presented OpenKit access token off-Main against durable server records.
 *
 * Computes the SHA-256 hash on Main and sends only the hash to the Core storage worker;
 * never performs synchronous SQLite reads or writes on the Main loop.
 *
 * @param coreDb Data root whose Core database holds the tokens.
 * @param secret Presented bearer token secret.
 * @param options Optional verification clock and redacted source summary.
 * @returns Verified non-secret token identity or null.
 */
export async function verifyOpenKitAccessTokenRecord(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  secret: string,
  options: {
    channel?: string;
    now?: Date;
    source?: string;
    runtimeConfigManager?: RuntimeConfigManager;
  } = {}
): Promise<VerifiedOpenKitAccessTokenRecord | null> {
  if (!isOpenKitAccessTokenSecret(secret)) return null;
  const expectedHash = hashOpenKitAccessTokenSecret(secret);
  return verifyOpenKitAccessTokenOffMain(coreDb.dataRoot, {
    expectedHash,
    ...(options.now ? { now: options.now.toISOString() } : {}),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.source === undefined ? {} : { source: options.source }),
  });
}
