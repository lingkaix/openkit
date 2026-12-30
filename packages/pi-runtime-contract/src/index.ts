import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';

/** Maximum UTF-8 bytes in one request line on the private Pi channel. */
export const PI_CHANNEL_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
/** Maximum UTF-8 bytes of one Turn prompt. */
export const PI_PROMPT_MAX_BYTES = 4 * 1024 * 1024;
/** Maximum serialized assistant content, including thinking and tool parts, in UTF-8 bytes. */
export const PI_RESULT_CONTENT_MAX_BYTES = 16 * 1024 * 1024;
/** Allow worst-case JSON escaping of the final text and space for the frame envelope. */
export const PI_CHANNEL_FRAME_MAX_BYTES = 6 * PI_RESULT_CONTENT_MAX_BYTES + 64 * 1024;
/** Maximum bytes of the encoded session handle. */
export const PI_SESSION_HANDLE_MAX_BYTES = 16 * 1024;
/** Maximum bytes before the first newline of a session file. */
export const PI_SESSION_HEADER_MAX_BYTES = 64 * 1024;

/** Reasons the host can report for a failed Turn. */
export const PI_FAILED_REASONS = [
  'Worker runtime stopped on its own without an OpenKit interrupt request.',
  'pi-final-message-empty',
  'pi-identity-failed',
  'pi-inference-failed',
  'pi-output-malformed',
  'pi-output-too-large',
  'pi-prompt-failed',
  'pi-route-mismatch',
  'pi-setup-failed',
  'pi-terminal-correlation-failed',
] as const;

/** One failure reason in a Turn settlement. */
export type PiFailureReason = (typeof PI_FAILED_REASONS)[number];

/** Only a requested native interrupt can produce this reason. */
export const PI_INTERRUPT_REASON = 'worker-interrupted';

/** Codes in unsuccessful responses to channel requests. */
export const PI_HOST_ERROR_CODES = [
  'invalid_request',
  'invalid_state',
  'identity_failed',
  'setup_failed',
  'busy',
] as const;

/** One request error, distinct from a failed Turn. */
export type HostErrorCode = (typeof PI_HOST_ERROR_CODES)[number];

/** Identity of the exact conversation that the retained handle names. */
export interface PiSessionHandle {
  /** Working directory recorded in the session header. */
  readonly cwd: string;
  /** Absolute session file path beneath the admitted state root. */
  readonly path: string;
  /** Nonempty identifier from the session header. */
  readonly sessionId: string;
}

/** Encodes a handle in the fixed key order used by the retained digest. */
export function encodePiSessionHandle(handle: PiSessionHandle): string {
  return JSON.stringify({ cwd: handle.cwd, path: handle.path, sessionId: handle.sessionId });
}

/** Binds the digest to the exact UTF-8 text, without parsing or normalizing it. */
export function digestPiSessionHandle(encoded: string): string {
  return createHash('sha256').update(encoded, 'utf8').digest('hex');
}

/** Checks the normalized strict child path. Each process must still prove the file and ancestors. */
export function isPiSessionPath(stateRoot: string, path: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path) return false;
  const child = relative(resolve(stateRoot), path);
  return child !== '' && !child.startsWith('..') && !isAbsolute(child);
}

/** Checks shape before canonical bytes, then location. Each process reports its own refusal. */
export function decodePiSessionHandle(
  encoded: string,
  stateRoot: string
): PiSessionHandle | 'malformed' | 'noncanonical' | 'outside' {
  let value: unknown;
  try {
    value = JSON.parse(encoded);
  } catch {
    return 'malformed';
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).sort().join(',') !== 'cwd,path,sessionId' ||
    !('cwd' in value) ||
    typeof value.cwd !== 'string' ||
    !('path' in value) ||
    typeof value.path !== 'string' ||
    !('sessionId' in value) ||
    typeof value.sessionId !== 'string' ||
    !value.sessionId.trim()
  )
    return 'malformed';
  const handle = { cwd: value.cwd, path: value.path, sessionId: value.sessionId };
  if (encodePiSessionHandle(handle) !== encoded) return 'noncanonical';
  return isPiSessionPath(stateRoot, handle.path) ? handle : 'outside';
}

/** Decodes only the bounded first line. Callers compare the id and cwd in their own order. */
export function decodePiSessionHeader(bytes: Uint8Array): { id: string; cwd: unknown } {
  const newline = bytes.subarray(0, PI_SESSION_HEADER_MAX_BYTES + 1).indexOf(10);
  if (newline < 0) throw new Error('Missing or oversized Pi session header.');
  const header: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, newline))
  );
  if (
    typeof header !== 'object' ||
    header === null ||
    !('type' in header) ||
    header.type !== 'session' ||
    !('id' in header) ||
    typeof header.id !== 'string'
  )
    throw new Error('Invalid Pi session header.');
  return { id: header.id, cwd: 'cwd' in header ? header.cwd : undefined };
}
