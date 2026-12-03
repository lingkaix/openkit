import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

/**
 * Hashes one raw worker route token for the scheduler-owned durable projection.
 *
 * @param token Raw unpadded base64url token.
 * @returns Lowercase hexadecimal SHA-256 digest of the decoded token bytes.
 */
export function hashWorkerRouteToken(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex');
}
