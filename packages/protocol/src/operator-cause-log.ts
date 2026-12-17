import { getSystemErrorMap } from 'node:util';

const REDACTED = '[redacted]';
const MAX_CAUSE_DEPTH = 8;
/** One shared inspection budget for the whole walk: the root plus every child read. */
const MAX_INSPECTIONS = 8;
const MAX_CAUSE_ENTRIES = 8;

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

type CauseConstructor = abstract new (...args: never[]) => object;

type CauseProjector = {
  readonly ctor: CauseConstructor;
  readonly project: (error: object) => CauseLink | undefined;
};

const projectors: CauseProjector[] = [];

/** Reads an own data field. A getter or setter is not called. */
export function readOperatorCauseField(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || descriptor.get || descriptor.set) return undefined;
  return descriptor.value;
}

/**
 * An owner registers the class it constructs. The projector may emit only closed class, code,
 * and diagnostic text. This module does not import owner classes.
 */
export function registerOperatorCauseProjector(
  ctor: CauseConstructor,
  project: (error: object) => CauseLink | undefined
): void {
  const index = projectors.findIndex((item) => item.ctor === ctor);
  const next = { ctor, project };
  if (index >= 0) projectors[index] = next;
  else projectors.push(next);
}

function unknownLink(): CauseLink {
  return { class: 'unknown', code: 'unknown', message: REDACTED };
}

/** Prototype identity. Reading `constructor` would call a getter on an untrusted object. */
function languageClass(error: object): string | undefined {
  const prototype: unknown = Object.getPrototypeOf(error);
  if (prototype === AggregateError.prototype) return 'AggregateError';
  if (prototype === EvalError.prototype) return 'EvalError';
  if (prototype === RangeError.prototype) return 'RangeError';
  if (prototype === ReferenceError.prototype) return 'ReferenceError';
  if (prototype === SyntaxError.prototype) return 'SyntaxError';
  if (prototype === TypeError.prototype) return 'TypeError';
  if (prototype === URIError.prototype) return 'URIError';
  if (prototype === Error.prototype) return 'Error';
  return undefined;
}

function nodeSystem(error: object): { code: string; errno: number; syscall?: string } | undefined {
  const errno = readOperatorCauseField(error, 'errno');
  if (typeof errno !== 'number' || !Number.isInteger(errno)) return undefined;
  const entry = getSystemErrorMap().get(errno);
  const code = entry?.[0];
  if (!code) return undefined;
  const syscall = readOperatorCauseField(error, 'syscall');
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

function projectCause(error: unknown): CauseLink {
  if (typeof error !== 'object' || error === null) return unknownLink();
  for (const projector of projectors) {
    if (error instanceof projector.ctor) {
      const projected = projector.project(error);
      if (projected) return projected;
    }
  }
  const className = languageClass(error);
  if (className) return languageLink(error, className);
  return unknownLink();
}

type InspectionBudget = { remaining: number };

/** Charges one inspection. The caller reads the value only after this returns true. */
function charge(budget: InspectionBudget): boolean {
  if (budget.remaining <= 0) return false;
  budget.remaining -= 1;
  return true;
}

function appendCause(
  error: unknown,
  links: CauseLink[],
  seen: Set<object>,
  depth: number,
  budget: InspectionBudget
): void {
  if (depth > MAX_CAUSE_DEPTH) return;
  if (error === undefined || error === null) return;
  if (typeof error === 'object') {
    if (seen.has(error)) return;
    seen.add(error);
  }
  links.push(projectCause(error));
  if (links.length >= MAX_CAUSE_ENTRIES || depth === MAX_CAUSE_DEPTH) return;
  if (typeof error !== 'object') return;
  if (error instanceof AggregateError) {
    const entries = readOperatorCauseField(error, 'errors');
    if (Array.isArray(entries)) {
      for (let index = 0; index < entries.length; index += 1) {
        if (!charge(budget)) return;
        appendCause(entries[index], links, seen, depth + 1, budget);
      }
    }
  }
  if (Object.hasOwn(error, 'cause')) {
    if (!charge(budget)) return;
    appendCause(readOperatorCauseField(error, 'cause'), links, seen, depth + 1, budget);
  }
}

function operatorCauseChain(error: unknown): readonly CauseLink[] {
  const links: CauseLink[] = [];
  const budget: InspectionBudget = { remaining: MAX_INSPECTIONS };
  if (!charge(budget)) return links;
  appendCause(error, links, new Set(), 1, budget);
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
