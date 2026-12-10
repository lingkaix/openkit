import { verifyOpenKitAccessTokenRecord } from './access-token-verification.js';
import type { IdentityPort } from './identity-port.js';

/** Captures the Identity owner's database at Entry composition. */
export function bindIdentityPort(
  coreDb: Parameters<typeof verifyOpenKitAccessTokenRecord>[0]
): IdentityPort {
  return { verifyBearerToken: verifyOpenKitAccessTokenRecord.bind(undefined, coreDb) };
}
