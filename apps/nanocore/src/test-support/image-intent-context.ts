import { randomBytes } from 'node:crypto';
import { executionJournalProcessWitness } from '../runtime/execution-journal.js';
import type { CoreWritePerCallContext } from '../storage/core-write-ports.js';

/** Keep the execution identity known to the test, with a fresh clock and trace per admission. */
export function imageContext(
  executionId: string,
  stepId: string,
  invocationId: string
): CoreWritePerCallContext {
  const start = BigInt(Date.now()) * 1000000n;
  return {
    processWitness: executionJournalProcessWitness(),
    observedAt: new Date().toISOString(),
    imageIntent: {
      executionId,
      stepId,
      invocationId,
      traceId: randomBytes(16).toString('hex'),
      rootSpanId: randomBytes(8).toString('hex'),
      stepSpanId: randomBytes(8).toString('hex'),
      startTimeUnixNano: start.toString(),
      deadlineUnixNano: (start + 900000000000n).toString(),
    },
  };
}
