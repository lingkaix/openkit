import { hash } from 'node:crypto';
import { OperationError } from '../operation-error.js';

/** A credential that Core made itself has this length. Core keeps only its digest. */
const OWN_CREDENTIAL = 43;
const MAYBE_OWN_CREDENTIALS = new RegExp(`[A-Za-z0-9_-]{${OWN_CREDENTIAL},}`, 'g');

/**
 * Finds the credentials in a text of which only the SHA-256 digests are known. Core digests the text of
 * a credential for the bridge, and the bytes that this text encodes for a route of Core.
 */
function* findByDigest(text: string, digests: readonly string[]): Generator<string> {
  if (digests.length === 0) return;
  for (const [run] of text.matchAll(MAYBE_OWN_CREDENTIALS))
    for (let start = 0; start + OWN_CREDENTIAL <= run.length; start += 1) {
      const candidate = run.slice(start, start + OWN_CREDENTIAL);
      if (
        digests.includes(hash('sha256', candidate)) ||
        digests.includes(hash('sha256', Buffer.from(candidate, 'base64url')))
      )
        yield candidate;
    }
}

/** Takes the credentials of a Worker out of a text. */
export function withoutSecrets(
  text: string,
  secrets: readonly string[],
  digests: readonly string[]
): string {
  return [...secrets, ...findByDigest(text, digests)].reduce(
    (clean, secret) => (secret ? clean.replaceAll(secret, '[credential]') : clean),
    text
  );
}

/**
 * Checks a file chunk by chunk for credentials that its Worker holds. It finds one that two chunks
 * share. Use one check for each file.
 *
 * @param digests The credentials that Core made for the Worker, when only their digests are left.
 */
export function createSecretCheck(
  secrets: readonly string[],
  digests: readonly string[] = []
): (chunk: Buffer) => void {
  const values = secrets.map((value) => Buffer.from(value, 'utf8'));
  const overlap = Math.max(
    digests.length > 0 ? OWN_CREDENTIAL - 1 : 0,
    ...values.map(({ byteLength }) => byteLength - 1)
  );
  let rest: Buffer = Buffer.alloc(0);
  return (chunk) => {
    const bytes = Buffer.concat([rest, chunk]);
    if (
      values.some((value) => value.byteLength > 0 && bytes.includes(value)) ||
      !findByDigest(bytes.toString('latin1'), digests).next().done
    )
      throw new OperationError(
        'invalid_request',
        'The file or the arguments of this call contain a credential of this Worker. Remove it and call again.',
        400
      );
    rest = bytes.subarray(Math.max(0, bytes.byteLength - overlap));
  };
}
