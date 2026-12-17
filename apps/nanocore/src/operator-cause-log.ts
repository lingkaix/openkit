import { getSystemErrorMap } from 'node:util';
import { RetrievalServiceError } from './retrieval-service.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import type { ControlWorkerFailureCode } from './storage/core-write-types.js';

const REDACTED = '[redacted]';
const MAX_CAUSE_DEPTH = 8;
const MAX_CAUSE_ENTRIES = 8;

/** Closed codes the storage owner puts on ControlStoreWorkerError. */
const CONTROL_WORKER_FAILURE_CODES = [
  'invalid-request',
  'not-open',
  'busy',
  'precondition',
  'constraint',
  'sql-failed',
  'no-space',
  'unavailable',
  'commit-unknown',
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
  'owner-missing',
  'owner-unsupported',
  'owner-recovery-required',
  'integrity',
  'snapshot-preparation-failed',
] as const satisfies readonly ControlWorkerFailureCode[];

function assertAllControlCodesListed(
  _listed: Exclude<
    ControlWorkerFailureCode,
    (typeof CONTROL_WORKER_FAILURE_CODES)[number]
  > extends never
    ? true
    : never
): void {}
assertAllControlCodesListed(true);

/** Closed codes RetrievalServiceError builds its own message from. */
const RETRIEVAL_CODES = [
  'invalid-request',
  'conflict',
  'unavailable',
  'resource-limited',
  'io',
] as const;

/**
 * Libuv syscall names. Node sometimes appends a path to `spawn`, so only an exact member is logged.
 */
const NODE_SYSCALLS = new Set([
  'accept',
  'access',
  'bind',
  'chdir',
  'chmod',
  'chown',
  'close',
  'connect',
  'copyfile',
  'execve',
  'fchmod',
  'fchown',
  'fdatasync',
  'fork',
  'fstat',
  'fsync',
  'ftruncate',
  'futimes',
  'getcwd',
  'getaddrinfo',
  'getnameinfo',
  'kill',
  'lchmod',
  'lchown',
  'link',
  'listen',
  'lstat',
  'lutimes',
  'mkdir',
  'mkdtemp',
  'open',
  'opendir',
  'pipe',
  'read',
  'readdir',
  'readlink',
  'readv',
  'realpath',
  'recv',
  'recvfrom',
  'recvmsg',
  'rename',
  'rmdir',
  'scandir',
  'send',
  'sendmsg',
  'sendto',
  'shutdown',
  'socket',
  'spawn',
  'stat',
  'symlink',
  'unlink',
  'utimes',
  'uv_spawn',
  'watch',
  'write',
  'writev',
]);

type CauseLink = {
  readonly class: string;
  readonly code: string | null;
  readonly message: string;
  readonly errno?: number;
  readonly syscall?: string;
};

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || descriptor.get || descriptor.set) return undefined;
  return descriptor.value;
}

function closedCode<T extends string>(codes: readonly T[], value: unknown): T | undefined {
  return typeof value === 'string' ? codes.find((code) => code === value) : undefined;
}

function unknownLink(): CauseLink {
  return { class: 'unknown', code: 'unknown', message: REDACTED };
}

function retrievalLink(error: RetrievalServiceError): CauseLink {
  const code = closedCode(RETRIEVAL_CODES, ownData(error, 'code'));
  if (!code) return { class: 'RetrievalServiceError', code: 'unknown', message: REDACTED };
  const uncertain = ownData(error, 'uncertain') === true;
  return {
    class: 'RetrievalServiceError',
    code,
    message: `Retrieval service ${code}${uncertain ? '; inspect publication before retry' : ''}.`,
  };
}

function controlLink(error: ControlStoreWorkerError): CauseLink {
  return {
    class: 'ControlStoreWorkerError',
    code: closedCode(CONTROL_WORKER_FAILURE_CODES, ownData(error, 'code')) ?? 'unknown',
    message: 'Control database writer operation failed.',
  };
}

function languageClass(error: object): string | undefined {
  if (error.constructor === AggregateError) return 'AggregateError';
  if (error.constructor === EvalError) return 'EvalError';
  if (error.constructor === RangeError) return 'RangeError';
  if (error.constructor === ReferenceError) return 'ReferenceError';
  if (error.constructor === SyntaxError) return 'SyntaxError';
  if (error.constructor === TypeError) return 'TypeError';
  if (error.constructor === URIError) return 'URIError';
  if (error.constructor === Error) return 'Error';
  return undefined;
}

function nodeSystem(error: object): { code: string; errno: number; syscall?: string } | undefined {
  const errno = ownData(error, 'errno');
  if (typeof errno !== 'number' || !Number.isInteger(errno)) return undefined;
  const entry = getSystemErrorMap().get(errno);
  const code = entry?.[0];
  if (!code) return undefined;
  const syscall = ownData(error, 'syscall');
  return {
    code,
    errno,
    ...(typeof syscall === 'string' && NODE_SYSCALLS.has(syscall) ? { syscall } : {}),
  };
}

function languageLink(error: object, className: string): CauseLink {
  const system = nodeSystem(error);
  if (!system) return { class: className, code: null, message: REDACTED };
  return {
    class: className,
    code: system.code,
    message: REDACTED,
    errno: system.errno,
    ...(system.syscall ? { syscall: system.syscall } : {}),
  };
}

/** Class, code, and diagnostic text chosen from the owner that constructed this value. */
function projectCause(error: unknown): CauseLink {
  if (typeof error !== 'object' || error === null) return unknownLink();
  if (error instanceof RetrievalServiceError) return retrievalLink(error);
  if (error instanceof ControlStoreWorkerError) return controlLink(error);
  const className = languageClass(error);
  if (className) return languageLink(error, className);
  return unknownLink();
}

function appendCause(error: unknown, links: CauseLink[], seen: Set<object>, depth: number): void {
  if (depth > MAX_CAUSE_DEPTH || links.length >= MAX_CAUSE_ENTRIES) return;
  if (error === undefined || error === null) return;
  if (typeof error === 'object') {
    if (seen.has(error)) return;
    seen.add(error);
  }
  links.push(projectCause(error));
  if (links.length >= MAX_CAUSE_ENTRIES || depth === MAX_CAUSE_DEPTH) return;
  if (typeof error !== 'object') return;
  if (error instanceof AggregateError) {
    const entries = ownData(error, 'errors');
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        appendCause(entry, links, seen, depth + 1);
        if (links.length >= MAX_CAUSE_ENTRIES) return;
      }
    }
  }
  if (Object.hasOwn(error, 'cause')) appendCause(ownData(error, 'cause'), links, seen, depth + 1);
}

function operatorCauseChain(error: unknown): readonly CauseLink[] {
  const links: CauseLink[] = [];
  appendCause(error, links, new Set(), 1);
  return links;
}

/**
 * Writes one operator record. Each cause level keeps owner class, code, and selected diagnostic text.
 * Any other value is `unknown` / `unknown` / `[redacted]`.
 *
 * @param event Stable event name chosen by the caller.
 * @param error Caught failure. Its message is not copied.
 * @param fields Caller-selected ids and stages. This function does not read them from the error.
 */
export function logRedactedErrorCause(
  event: string,
  error: unknown,
  fields?: Record<string, string | number | boolean | null>
): void {
  console.error(event, { ...fields, causes: operatorCauseChain(error) });
}
