import { OperationError } from '../operation-error.js';

/** The longest answer of the Knowledge Manager, as JSON with its citations and its uncertainty. */
const MAX_ANSWER_BYTES = 512 * 1024;

/** An answer is never shortened, because its reader could not tell. */
export const answerTooLong = () =>
  new OperationError(
    'knowledge_query_failed',
    'The answer is too long. Ask a narrower question.',
    422
  );

export function assertAnswerLength(answer: unknown): void {
  if (Buffer.byteLength(JSON.stringify(answer)) > MAX_ANSWER_BYTES) throw answerTooLong();
}
