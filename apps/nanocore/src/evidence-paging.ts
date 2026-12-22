import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import type { z } from 'zod';
import { OperationError } from './operation-error.js';

/** Narrows evidence to one Turn, one Item or one capability call. */
export type EvidenceFilter = z.infer<typeof TimelineEvidenceFilterSchema>;

/**
 * Encodes the position after which a list continues.
 *
 * A continuation names its list, its scope and its last row. It gives no access: the next call is
 * admitted and filtered like the first one.
 */
export function encodeContinuation(position: readonly unknown[]): string {
  return Buffer.from(JSON.stringify(position)).toString('base64url');
}

/** Reads a continuation of one list; one that is malformed or of another scope is refused. */
export function decodeContinuation<T>(
  cursor: string | undefined,
  schema: z.ZodType<T>,
  belongs: (position: T) => boolean = () => true
): T | undefined {
  if (cursor === undefined) return undefined;
  const bytes = Buffer.from(cursor, 'base64url');
  let position: T | undefined;
  try {
    position = schema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    // Reported below without the content of the cursor.
  }
  if (position === undefined || bytes.toString('base64url') !== cursor || !belongs(position))
    throw new OperationError('invalid_request', 'The continuation is not valid here.', 400);
  return position;
}

/** Takes the filter of a call. A continuation keeps the filter that it started with. */
export function evidenceFilter(input: EvidenceFilter, started?: EvidenceFilter): EvidenceFilter {
  const { turnId, capabilityCallId, itemId } = input;
  const given = TimelineEvidenceFilterSchema.parse({ turnId, capabilityCallId, itemId });
  if (!started) return given;
  for (const key of ['turnId', 'capabilityCallId', 'itemId'] as const)
    if (given[key] !== undefined && given[key] !== started[key])
      throw new OperationError(
        'invalid_request',
        'An evidence continuation cannot change its selectors.',
        400
      );
  return started;
}
