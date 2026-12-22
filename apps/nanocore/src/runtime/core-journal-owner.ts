import { OperationError } from '../operation-error.js';
import type {
  ControlCoreImageResult,
  ControlCoreJournalInput,
} from '../storage/core-journal-codecs.js';
import type { CoreWritePerCallContext } from '../storage/core-write-ports.js';
import type { CoreDb } from '../storage/db.js';

/** Legacy Core journal write options accepted for caller compatibility during migration. */
export interface CoreJournalCallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly deadline?: unknown;
  readonly originalKey?: unknown;
  readonly expectedTenure?: unknown;
}

/**
 * Legacy Core journal bridge — fails closed until callers use registered Execution storage
 * operations directly on the shared off-Main storage path.
 */
export async function publishCoreJournal(
  _db: CoreDb,
  _input: ControlCoreJournalInput | ControlCoreImageResult,
  _options?: CoreJournalCallOptions,
  _context?: CoreWritePerCallContext
): Promise<string | null> {
  throw new OperationError(
    'core_journal_operation_pending',
    'Core journal operation requires migration to the shared storage path.',
    503
  );
}
