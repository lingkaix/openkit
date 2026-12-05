import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Turn } from '@openkit/protocol';
import { InMemoryFs } from 'just-bash';
import type { KnowledgeNotebook } from './notebook.js';
import { NotebookError, validateNotebookFiles } from './notebook.js';
import type { NotebookEdit } from './notebook-publication.js';

/** Projects bounded model input; its delivered digest does not replace retained page or Source identity. */
export function notebookTextExcerpt(text: string, maxBytes: number) {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  const content = bytes.subarray(0, end).toString('utf8');
  return {
    content,
    truncated: end < bytes.length,
    deliveredDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
  };
}

/** Fixed owner bounds, shared with native Tool descriptions rather than authored configuration. */
export const NOTEBOOK_EDITING_LIMITS = {
  workspaceBytes: 32 * 1024 * 1024,
  fileBytes: 2 * 1024 * 1024,
  changedFiles: 256,
  scriptBytes: 64 * 1024,
  outputBytes: 64 * 1024,
} as const;

/** Only interpreted file/text commands are supplied; optional runtimes and effects stay absent. */
export const NOTEBOOK_EDITING_COMMANDS = [
  'cat',
  'printf',
  'echo',
  'ls',
  'mkdir',
  'rmdir',
  'touch',
  'rm',
  'cp',
  'mv',
  'pwd',
  'head',
  'tail',
  'wc',
  'stat',
  'grep',
  'rg',
  'sed',
  'awk',
  'sort',
  'uniq',
  'cut',
  'paste',
  'tr',
  'rev',
  'nl',
  'fold',
  'expand',
  'unexpand',
  'join',
  'tee',
  'find',
  'basename',
  'dirname',
  'tree',
  'du',
  'xargs',
  'true',
  'false',
  'jq',
  'yq',
  'diff',
  'seq',
  'expr',
  'sha256sum',
] as const;

/** Memory ceiling for the isolated interpreter; the 32 MiB workspace stays well inside it. */
const NOTEBOOK_EDITING_WORKER_MEMORY_MB = 256;

/** Only native categories cross the Tool boundary; exception text and paths stay private. */
function scriptRefusal(
  category: 'syntax_error' | 'limit_exceeded' | 'path_refused' | 'command_unsupported' | 'failed'
): NotebookError {
  return new NotebookError('invalid_request', undefined, [`notebook.script_${category}`]);
}

/** All data lives in memory; the mutation boundary also protects omitted immutable base members. */
export class NotebookEditingFs extends InMemoryFs {
  private changed = new Set<string>();

  constructor(
    private readonly initial: Record<string, string>,
    private readonly basePaths: ReadonlySet<string>,
    private readonly selected: ReadonlySet<string>
  ) {
    super(initial, { maxTotalBytes: NOTEBOOK_EDITING_LIMITS.workspaceBytes });
  }

  private writable(path: string, directory = false): string {
    const normalized = posix.resolve('/', path);
    if (!normalized.startsWith('/notebook/')) throw scriptRefusal('path_refused');
    const relative = normalized.slice('/notebook/'.length);
    if (directory) {
      if (
        relative !== '@sources' &&
        !relative
          .split('/')
          .every(
            (part) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(part) && part !== '.' && part !== '..'
          )
      )
        throw scriptRefusal('path_refused');
    } else {
      try {
        validateNotebookFiles({ [relative]: '' }, true);
      } catch {
        throw scriptRefusal('path_refused');
      }
      if (this.basePaths.has(relative) && !this.selected.has(relative))
        throw scriptRefusal('path_refused');
    }
    return normalized;
  }

  private changedPaths(path: string, bytes: Uint8Array | null): Set<string> {
    const next = new Set(this.changed);
    const original = this.initial[path];
    const unchanged =
      bytes === null
        ? original === undefined
        : original !== undefined && Buffer.from(original).equals(Buffer.from(bytes));
    if (unchanged) next.delete(path);
    else next.add(path);
    if (next.size > NOTEBOOK_EDITING_LIMITS.changedFiles)
      throw Object.assign(scriptRefusal('limit_exceeded'), {
        message: 'Notebook edits exceed 256 changed files.',
      });
    return next;
  }

  override async writeFile(
    path: string,
    content: string | Uint8Array,
    options?: Parameters<InMemoryFs['writeFile']>[2]
  ): Promise<void> {
    path = this.writable(path);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const bytes =
      typeof content === 'string'
        ? Buffer.from(content, encoding === 'binary' ? 'latin1' : (encoding ?? 'utf8'))
        : Buffer.from(content);
    if (bytes.length > NOTEBOOK_EDITING_LIMITS.fileBytes) throw scriptRefusal('limit_exceeded');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw scriptRefusal('failed');
    }
    const next = this.changedPaths(path, bytes);
    await super.writeFile(path, bytes);
    this.changed = next;
  }

  override async appendFile(
    path: string,
    content: string | Uint8Array,
    options?: Parameters<InMemoryFs['writeFile']>[2]
  ): Promise<void> {
    this.writable(path);
    const prior = (await this.exists(path)) ? await this.readFileBuffer(path) : new Uint8Array();
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const appended =
      typeof content === 'string'
        ? Buffer.from(content, encoding === 'binary' ? 'latin1' : (encoding ?? 'utf8'))
        : content;
    await this.writeFile(path, Buffer.concat([prior, appended]));
  }

  override async mkdir(path: string, options?: Parameters<InMemoryFs['mkdir']>[1]): Promise<void> {
    this.writable(path, true);
    await super.mkdir(path, options);
  }

  override async rm(path: string, options?: Parameters<InMemoryFs['rm']>[1]): Promise<void> {
    const normalized = posix.resolve('/', path);
    const paths = this.getAllPaths().filter(
      (entry) => entry === normalized || entry.startsWith(`${normalized}/`)
    );
    if (!paths.length) this.writable(normalized);
    const before = this.changed;
    try {
      for (const entry of paths) {
        const directory = (await this.stat(entry)).isDirectory;
        this.writable(entry, directory);
        if (!directory) this.changed = this.changedPaths(entry, null);
      }
      await super.rm(normalized, options);
    } catch (error) {
      this.changed = before;
      throw error;
    }
  }

  override async cp(
    src: string,
    dest: string,
    options?: Parameters<InMemoryFs['cp']>[2]
  ): Promise<void> {
    if ((await this.stat(src)).isDirectory) {
      if (!options?.recursive) throw scriptRefusal('command_unsupported');
      this.writable(dest, true);
      await this.mkdir(dest, { recursive: true });
      for (const name of await this.readdir(src))
        await this.cp(posix.join(src, name), posix.join(dest, name), options);
    } else await this.writeFile(dest, await this.readFileBuffer(src));
  }

  override async mv(src: string, dest: string): Promise<void> {
    const normalized = posix.resolve('/', src);
    for (const entry of this.getAllPaths().filter(
      (path) => path === normalized || path.startsWith(`${normalized}/`)
    ))
      this.writable(entry, (await this.stat(entry)).isDirectory);
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true });
  }

  override async createExclusive(
    path: string,
    options: Parameters<InMemoryFs['createExclusive']>[1]
  ): Promise<void> {
    path = this.writable(path, options.directory);
    const next = options.directory ? this.changed : this.changedPaths(path, new Uint8Array());
    await super.createExclusive(path, options);
    this.changed = next;
  }

  override async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
    this.writable(path);
    await super.utimes(path, atime, mtime);
  }

  override async chmod(): Promise<void> {
    throw scriptRefusal('command_unsupported');
  }
  override async symlink(): Promise<void> {
    throw scriptRefusal('command_unsupported');
  }
  override async link(): Promise<void> {
    throw scriptRefusal('command_unsupported');
  }
}

/** Bounded script observation; a nonzero exit says nothing about publication. */
export interface NotebookEditingResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

/** Reads the admitted Turn budget at Tool access; an unpinned editor has no replacement deadline. */
export function notebookEditingDeadline(
  turn: Pick<Turn, 'startedAt' | 'internalExecution'>
): number {
  const limit = turn.internalExecution?.limits?.deadlineMs;
  if (limit === undefined || turn.startedAt === null) throw new NotebookError('invalid_request');
  return Date.parse(turn.startedAt) + limit;
}

/** Initial volatile-tree state crossing into the dedicated interpreter thread once per editing workspace. */
export interface NotebookEditingWorkerData {
  readonly initial: Record<string, string>;
  readonly basePaths: readonly string[];
  readonly selected: readonly string[];
}

/** Serialized interpreter operation; the facade's busy fence gives each ID one in-flight receiver. */
export type NotebookEditingWorkerRequest =
  | {
      readonly kind: 'execute';
      readonly id: number;
      readonly script: string;
      readonly maxExecutionTimeMs: number;
    }
  | { readonly kind: 'snapshot'; readonly id: number };

type NotebookWorkerReply = {
  readonly id: number;
  readonly kind: 'executed' | 'snapshot' | 'error';
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly syntaxError?: boolean;
  readonly files?: Record<string, string>;
  readonly name?: string;
  readonly syntax?: boolean;
  readonly notebook?: {
    readonly code: 'invalid_request' | 'conflict' | 'recovery_required' | 'review_required';
    readonly currentRevision?: string;
    readonly diagnostics?: readonly string[];
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function decodeWorkerReply(value: unknown): NotebookWorkerReply | undefined {
  if (!isRecord(value) || typeof value.id !== 'number' || !Number.isInteger(value.id)) return;
  if (value.kind === 'executed') {
    if (
      typeof value.exitCode !== 'number' ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string' ||
      typeof value.syntaxError !== 'boolean'
    )
      return;
  } else if (value.kind === 'snapshot') {
    if (!isStringRecord(value.files)) return;
  } else if (value.kind === 'error') {
    if (
      typeof value.name !== 'string' ||
      typeof value.syntax !== 'boolean' ||
      (value.notebook !== undefined && !isRecord(value.notebook)) ||
      (isRecord(value.notebook) && typeof value.notebook.code !== 'string')
    )
      return;
  } else return;
  return value as NotebookWorkerReply;
}

/** Starts one isolated interpreter owner using the same compiled/test/source entry rules as other NanoCore workers. */
function startNotebookEditingWorker(workerData: NotebookEditingWorkerData): Worker {
  const options = {
    workerData,
    resourceLimits: {
      maxOldGenerationSizeMb: NOTEBOOK_EDITING_WORKER_MEMORY_MB,
      maxYoungGenerationSizeMb: 32,
    },
  };
  let worker: Worker;
  if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
    worker = new Worker(
      pathToFileURL(
        join(tmpdir(), 'nanocore-worker', 'dist', 'knowledge', 'notebook-agent-editing-worker.js')
      ),
      options
    );
  } else if (import.meta.url.endsWith('.ts')) {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
    const entry = new URL('./notebook-agent-editing-worker.ts', import.meta.url).href;
    worker = new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entry)}); });`,
      { ...options, eval: true }
    );
  } else {
    worker = new Worker(new URL('./notebook-agent-editing-worker.js', import.meta.url), options);
  }
  worker.unref();
  return worker;
}

function namedError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

function throwWorkerReplyError(reply: NotebookWorkerReply): never {
  if (reply.notebook)
    throw new NotebookError(
      reply.notebook.code,
      reply.notebook.currentRevision,
      reply.notebook.diagnostics
    );
  if (reply.syntax) throw new SyntaxError();
  throw namedError(reply.name || 'NotebookWorkerError');
}

/** Native admission pins all authority and exact bytes before exposing these two KM operations. */
export function createNotebookAgentEditing<Result extends { readonly outcome: string }>(input: {
  readonly notebook: KnowledgeNotebook;
  readonly baseRevision: string;
  readonly requestId: string;
  readonly files: Readonly<Record<string, string>>;
  readonly sources?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly revalidate: () => void;
  /** Uses the existing publisher or saves the exact existing pending Proposal. */
  readonly submit: (edit: NotebookEdit) => Promise<Result>;
}) {
  input.revalidate();
  const fixedFiles = { ...input.files };
  const base = input.notebook.inspectRevision(input.baseRevision);
  validateNotebookFiles(fixedFiles, true);
  const selected = new Set(Object.keys(fixedFiles));
  const admitted = input.notebook.readContent(input.baseRevision, [...selected]);
  const initial: Record<string, string> = {};
  let admittedBytes = 0;
  for (const [path, content] of Object.entries(fixedFiles)) {
    if (admitted[path] !== content) throw new NotebookError('invalid_request');
    initial[`/notebook/${path}`] = content;
  }
  for (const [path, content] of Object.entries(input.sources ?? {})) {
    if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/.test(path))
      throw new NotebookError('invalid_request');
    initial[`/sources/${path}`] = content;
  }
  for (const content of Object.values(initial)) {
    admittedBytes += Buffer.byteLength(content);
    if (
      Buffer.byteLength(content) > NOTEBOOK_EDITING_LIMITS.fileBytes ||
      Buffer.from(content).toString('utf8') !== content
    )
      throw new NotebookError('invalid_request');
  }
  if (admittedBytes > NOTEBOOK_EDITING_LIMITS.workspaceBytes)
    throw new NotebookError('invalid_request');
  const basePaths = new Set([
    ...Object.keys(base.entries),
    ...Object.keys(input.notebook.readSourcePointers(input.baseRevision)).map(
      (id) => `@sources/${id}.md`
    ),
  ]);
  let worker: Worker | undefined;
  let workerGone = false;
  let lifetimeTimer: NodeJS.Timeout | undefined;
  let nextRequestId = 0;
  const pending = new Map<
    number,
    {
      readonly expectedKind: Exclude<NotebookWorkerReply['kind'], 'error'>;
      readonly resolve: (reply: NotebookWorkerReply) => void;
      readonly reject: (error: Error) => void;
      readonly timer: NodeJS.Timeout;
      readonly abort: () => void;
    }
  >();
  const settle = (id: number, error?: Error, reply?: NotebookWorkerReply) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    input.signal.removeEventListener('abort', entry.abort);
    if (pending.size === 0) worker?.unref();
    if (error) entry.reject(error);
    else entry.resolve(reply!);
  };
  const disposeWorker = () => {
    workerGone = true;
    if (lifetimeTimer) clearTimeout(lifetimeTimer);
    input.signal.removeEventListener('abort', abortLifetime);
    const current = worker;
    worker = undefined;
    if (current) void current.terminate().catch(() => undefined);
  };
  const terminateWith = (id: number, error: Error) => {
    settle(id, error);
    disposeWorker();
  };
  const abortLifetime = () => disposeWorker();
  const failWorker = () => {
    const error = namedError('NotebookWorkerError');
    for (const id of [...pending.keys()]) settle(id, error);
    disposeWorker();
  };
  const ensureWorker = (): Worker => {
    if (workerGone) throw namedError('NotebookWorkerError');
    if (worker) return worker;
    const current = startNotebookEditingWorker({
      initial,
      basePaths: [...basePaths],
      selected: [...selected],
    });
    worker = current;
    input.signal.addEventListener('abort', abortLifetime, { once: true });
    lifetimeTimer = setTimeout(
      () => {
        // An active request has its own same-deadline timeout, which keeps the limit refusal category.
        if (pending.size === 0) disposeWorker();
      },
      Math.max(1, input.deadlineMs - Date.now())
    );
    lifetimeTimer.unref();
    current.on('message', (value: unknown) => {
      const reply = decodeWorkerReply(value);
      if (!reply) {
        failWorker();
        return;
      }
      const entry = pending.get(reply.id);
      if (!entry) return;
      // A queued worker message can run before its overdue request timer.
      if (Date.now() >= input.deadlineMs) {
        terminateWith(reply.id, namedError('ExecutionLimitError'));
        return;
      }
      if (reply.kind !== entry.expectedKind && reply.kind !== 'error') {
        failWorker();
        return;
      }
      settle(reply.id, undefined, reply);
    });
    current.once('error', failWorker);
    current.once('exit', failWorker);
    return current;
  };
  const invokeWorker = (
    request:
      | { readonly kind: 'execute'; readonly script: string; readonly maxExecutionTimeMs: number }
      | { readonly kind: 'snapshot' },
    timeoutMs: number
  ): Promise<NotebookWorkerReply> => {
    const current = ensureWorker();
    const id = ++nextRequestId;
    return new Promise((resolve, reject) => {
      const abort = () => terminateWith(id, new DOMException('AbortError', 'AbortError'));
      const timer = setTimeout(
        () => terminateWith(id, namedError('ExecutionLimitError')),
        Math.max(1, timeoutMs)
      );
      timer.unref();
      pending.set(id, {
        expectedKind: request.kind === 'execute' ? 'executed' : 'snapshot',
        resolve,
        reject,
        timer,
        abort,
      });
      input.signal.addEventListener('abort', abort, { once: true });
      current.ref();
      try {
        current.postMessage({ ...request, id });
      } catch {
        terminateWith(id, namedError('NotebookWorkerError'));
      }
    });
  };
  let ended = false;
  let busy = false;
  let scriptExecuted = false;
  const assertOpen = () => {
    input.signal.throwIfAborted();
    if (ended || busy || Date.now() >= input.deadlineMs) throw new NotebookError('invalid_request');
    input.revalidate();
  };
  return {
    /** Interprets one bounded script against the same volatile tree for this Turn. */
    async workspaceUpdate(request: { readonly script: string }): Promise<NotebookEditingResult> {
      assertOpen();
      if (
        typeof request.script !== 'string' ||
        Object.keys(request).some((key) => key !== 'script')
      )
        throw scriptRefusal('failed');
      if (Buffer.byteLength(request.script) > NOTEBOOK_EDITING_LIMITS.scriptBytes)
        throw scriptRefusal('limit_exceeded');
      busy = true;
      try {
        const remainingMs = Math.max(1, input.deadlineMs - Date.now());
        const maxExecutionTimeMs = Math.min(10_000, remainingMs);
        // Force termination is reserved for the Turn deadline; the shorter per-call cap is enforced inside the interpreter so reaching it cannot discard this Turn's volatile filesystem.
        scriptExecuted = true;
        const reply = await invokeWorker(
          { kind: 'execute', script: request.script, maxExecutionTimeMs },
          remainingMs
        );
        if (reply.kind === 'error') throwWorkerReplyError(reply);
        if (reply.syntaxError) throw scriptRefusal('syntax_error');
        const stdout = Buffer.from(reply.stdout ?? '')
          .subarray(0, NOTEBOOK_EDITING_LIMITS.outputBytes)
          .toString('utf8');
        const stderr = Buffer.from(reply.stderr ?? '')
          .subarray(0, NOTEBOOK_EDITING_LIMITS.outputBytes - Buffer.byteLength(stdout))
          .toString('utf8');
        return {
          exitCode: reply.exitCode ?? 1,
          stdout,
          stderr,
          truncated:
            Buffer.byteLength(reply.stdout ?? '') + Buffer.byteLength(reply.stderr ?? '') >=
            NOTEBOOK_EDITING_LIMITS.outputBytes,
        };
      } catch (error) {
        input.signal.throwIfAborted();
        if (error instanceof NotebookError && error.diagnostics?.length) throw error;
        // Pinned interpreter labels select constants only; never return a library error message.
        const name = error instanceof Error ? error.name : '';
        if (error instanceof SyntaxError || name === 'ParseException' || name === 'LexerError')
          throw scriptRefusal('syntax_error');
        if (name === 'ExecutionLimitError') throw scriptRefusal('limit_exceeded');
        if (name === 'SecurityViolationError') throw scriptRefusal('command_unsupported');
        throw scriptRefusal('failed');
      } finally {
        busy = false;
      }
    },
    /** Submits exactly the current admitted edit tree; final validation includes omitted immutable pages. */
    async notebookUpdate(request: {
      readonly summary: string;
    }): Promise<Result | { readonly outcome: 'no_change' }> {
      assertOpen();
      if (
        typeof request.summary !== 'string' ||
        Object.keys(request).some((key) => key !== 'summary') ||
        Buffer.byteLength(request.summary) > 4096
      )
        throw new NotebookError('invalid_request');
      busy = true;
      try {
        let files = fixedFiles;
        if (scriptExecuted) {
          try {
            const reply = await invokeWorker(
              { kind: 'snapshot' },
              Math.max(1, input.deadlineMs - Date.now())
            );
            if (reply.kind === 'error') throwWorkerReplyError(reply);
            if (reply.kind !== 'snapshot' || reply.files === undefined)
              throw new NotebookError('invalid_request');
            files = reply.files;
          } catch (error) {
            input.signal.throwIfAborted();
            if (error instanceof NotebookError) throw error;
            throw new NotebookError('invalid_request');
          }
        }
        validateNotebookFiles(files, true);
        const changes = [...new Set([...selected, ...Object.keys(files)])]
          .sort()
          .filter((path) => fixedFiles[path] !== files[path])
          .map((path) => ({ path, content: files[path] ?? null }));
        if (changes.length > NOTEBOOK_EDITING_LIMITS.changedFiles)
          throw new NotebookError('invalid_request');
        input.revalidate();
        input.signal.throwIfAborted();
        if (Date.now() >= input.deadlineMs) {
          ended = true;
          disposeWorker();
          throw new NotebookError('invalid_request');
        }
        if (!changes.length) {
          ended = true;
          disposeWorker();
          return { outcome: 'no_change' };
        }
        const result = await input.submit({
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          changes,
          summary: request.summary,
        });
        if (result.outcome === 'published' || result.outcome === 'review_required') {
          ended = true;
          disposeWorker();
        }
        return result;
      } finally {
        busy = false;
      }
    },
  };
}
