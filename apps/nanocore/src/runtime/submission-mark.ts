import { sha256Hex } from '@openkit/protocol/digest';

/**
 * The identity that a Worker reports with `input.consumed`: of the attempt for the input of a Turn, and
 * of the Item for an instruction to a running Turn.
 */
export const submissionIdOf = (identity: string): string => sha256Hex(identity);

/**
 * The text of one submission with its mark. An equal text of another submission then has other bytes, so
 * a Worker can tell which one its native work processes.
 */
export const withSubmissionMark = (text: string, identity: string): string =>
  `${text}\n\nOpenKit submission ${submissionIdOf(identity)}`;
