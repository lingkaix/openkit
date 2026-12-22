import { OperationError } from '../operation-error.js';

/**
 * Checks a file chunk by chunk for credentials that its Worker holds. It finds one that two chunks
 * share. Use one check for each file.
 */
export function createSecretCheck(secrets: readonly string[]): (chunk: Buffer) => void {
  const values = secrets.map((value) => Buffer.from(value, 'utf8'));
  const overlap = Math.max(0, ...values.map(({ byteLength }) => byteLength - 1));
  let rest: Buffer = Buffer.alloc(0);
  return (chunk) => {
    const bytes = Buffer.concat([rest, chunk]);
    if (values.some((value) => value.byteLength > 0 && bytes.includes(value)))
      throw new OperationError(
        'invalid_request',
        'The file or the arguments of this call contain a credential of this Worker. Remove it and call again.',
        400
      );
    rest = bytes.subarray(Math.max(0, bytes.byteLength - overlap));
  };
}
