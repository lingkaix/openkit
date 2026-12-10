import type { verifyOpenKitAccessTokenRecord } from './access-token-verification.js';

/** P04: verifies a bearer at Entry without passing the database or token store. */
export interface IdentityPort {
  /** The Identity owner returns null for revoked, invalid or run-subject credentials. */
  verifyBearerToken(
    secret: string,
    options?: Parameters<typeof verifyOpenKitAccessTokenRecord>[2]
  ): ReturnType<typeof verifyOpenKitAccessTokenRecord>;
}
