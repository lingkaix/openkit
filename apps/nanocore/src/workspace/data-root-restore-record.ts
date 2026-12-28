import { RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import type { z } from 'zod';

/**
 * Source-side readability or validity error encountered while inspecting a replaced deployment
 * during whole-deployment restore. Local command/environment errors (such as ENOSPC, unwritable
 * staging directories, or programming faults) must NOT be wrapped in this class.
 */
export class RestoreSourceUnreadableError extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions
  ) {
    super(reason, options);
    this.name = 'RestoreSourceUnreadableError';
  }
}

/** A newer writer can supply valid data that this release cannot interpret. */
export function checkRestoreVersion(subject: string, version: unknown): void {
  if (typeof version === 'number' && Number.isInteger(version) && version > RETAINED_FORMAT_VERSION)
    throw new Error(
      `${subject} uses a newer format. Use the release of the deployment being replaced.`
    );
}

// The normal readers throw their original errors. Only the inspection of a named
// replaced record can report its format as unreadable to the restore operator.
export function restoreRecord(subject: string, version: unknown) {
  checkRestoreVersion(subject, version);
  if (version !== RETAINED_FORMAT_VERSION)
    throw new RestoreSourceUnreadableError(`${subject}: unsupported record version`);
  function invalid(cause: Error): never {
    throw new RestoreSourceUnreadableError(`${subject}: invalid record`, { cause });
  }
  return {
    invalid,
    json(text: string): unknown {
      try {
        return JSON.parse(text);
      } catch (cause) {
        // Only the native parser of this field runs in the try block.
        if (!(cause instanceof SyntaxError)) throw cause;
        throw new RestoreSourceUnreadableError(`${subject}: invalid JSON`, { cause });
      }
    },
    parse<T>(schema: z.ZodType<T>, value: unknown): T {
      const result = schema.safeParse(value);
      if (!result.success) return invalid(result.error);
      return result.data;
    },
  };
}

export const storedRecord = {
  invalid(cause: Error): never {
    throw cause;
  },
  json: (text: string): unknown => JSON.parse(text),
  parse: <T>(schema: z.ZodType<T>, value: unknown) => schema.parse(value),
};
