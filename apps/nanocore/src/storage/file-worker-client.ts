import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  FileWorkerErrorCode,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerReply,
  FileWorkerRequest,
} from './file-worker-protocol.js';

/** Typed error raised by the shared off-Main file worker. */
export class FileWorkerError extends Error {
  constructor(
    public readonly code: FileWorkerErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'FileWorkerError';
  }
}

interface PendingTask {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
}

class SharedFileWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingTask>();

  private spawn(): Worker {
    if (import.meta.url.endsWith('.ts')) {
      const vitestBundle = join(
        tmpdir(),
        'nanocore-worker',
        'dist',
        'storage',
        'file-worker-entry.mjs'
      );
      if (process.env.VITEST === 'true' && existsSync(vitestBundle)) {
        return new Worker(pathToFileURL(vitestBundle));
      }
      const require = createRequire(import.meta.url);
      const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
      const entryUrl = new URL('./file-worker-entry.ts', import.meta.url).href;
      return new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
        { eval: true }
      );
    }
    return new Worker(new URL('./file-worker-entry.bundle.mjs', import.meta.url));
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.spawn();
    worker.unref();
    worker.on('message', (reply: FileWorkerReply) => {
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      entry.cleanup();
      if (this.pending.size === 0 && this.worker === worker) {
        worker.unref();
      }
      if (reply.ok) {
        entry.resolve(reply.value);
      } else {
        entry.reject(new FileWorkerError(reply.code, reply.message));
      }
    });
    const failAll = (cause?: unknown) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const entry of entries) {
        entry.cleanup();
        entry.reject(
          new FileWorkerError('io_error', 'File worker exited unexpectedly.', { cause })
        );
      }
    };
    worker.on('error', (error) => failAll(error));
    worker.on('exit', (code) => {
      if (code !== 0 || this.pending.size > 0) failAll();
      else if (this.worker === worker) this.worker = null;
    });
    this.worker = worker;
    return worker;
  }

  async call<T>(
    request:
      | Omit<Extract<FileWorkerRequest, { kind: 'write-atomic' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'write-content-verified' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'read-verified' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'read-text' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'exists' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'sync-tree' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'ensure-workspace-kb-config' }>, 'id'>
      | Omit<Extract<FileWorkerRequest, { kind: 'search-knowledge-pages' }>, 'id'>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw new FileWorkerError('io_error', 'File operation aborted.');
    }
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        if (this.pending.size === 0 && this.worker === worker) {
          worker.unref();
        }
        rejectPromise(new FileWorkerError('io_error', 'File operation aborted.'));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      this.pending.set(id, {
        resolve: resolvePromise as (value: unknown) => void,
        reject: rejectPromise,
        cleanup,
      });
      worker.ref();
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        worker.postMessage({ ...request, id } as FileWorkerRequest);
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        if (this.pending.size === 0 && this.worker === worker) {
          worker.unref();
        }
        rejectPromise(
          new FileWorkerError('io_error', 'Failed to post file worker task.', { cause: error })
        );
      }
    });
  }

  async shutdown(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    await worker.terminate();
  }
}

const sharedFileWorker = new SharedFileWorkerClient();

/** Shuts down the shared off-Main file worker cleanly. */
export async function shutdownFileWorker(): Promise<void> {
  await sharedFileWorker.shutdown();
}

export function fileWorkerExists(path: string, signal?: AbortSignal): Promise<boolean> {
  return sharedFileWorker
    .call<{ readonly exists: boolean }>({ kind: 'exists', path }, signal)
    .then((res) => res.exists);
}

export function fileWorkerSyncTree(path: string, signal?: AbortSignal): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'sync-tree', path }, signal)
    .then(() => undefined);
}

export function fileWorkerWriteAtomic(
  path: string,
  bytes: Uint8Array | string,
  options?: {
    readonly createDirs?: boolean | undefined;
    readonly dirSync?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly byteLength: number; readonly digest: string }> {
  const payload = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  return sharedFileWorker.call(
    {
      kind: 'write-atomic',
      path,
      bytes: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
      createDirs: options?.createDirs,
      dirSync: options?.dirSync,
    },
    options?.signal
  );
}

export function fileWorkerWriteContentVerified(
  path: string,
  bytes: Uint8Array,
  expectedDigest: string,
  options?: {
    readonly createDirs?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly existed: boolean; readonly byteLength: number; readonly digest: string }> {
  return sharedFileWorker.call(
    {
      kind: 'write-content-verified',
      path,
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      expectedDigest,
      createDirs: options?.createDirs,
    },
    options?.signal
  );
}

export async function fileWorkerReadVerifiedText(
  input: {
    readonly root: string;
    readonly relativePath: string;
    readonly expectedByteLength?: number | undefined;
    readonly expectedDigest?: string | undefined;
    readonly maxBytes?: number | undefined;
  },
  signal?: AbortSignal
): Promise<string> {
  const res = await sharedFileWorker.call<{ readonly bytes: Uint8Array }>(
    {
      kind: 'read-verified',
      root: input.root,
      relativePath: input.relativePath,
      expectedByteLength: input.expectedByteLength,
      expectedDigest: input.expectedDigest,
      maxBytes: input.maxBytes,
    },
    signal
  );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(res.bytes);
  } catch (error) {
    throw new FileWorkerError('recovery_required', 'Content is not valid UTF-8.', { cause: error });
  }
}

export function fileWorkerReadText(
  path: string,
  options?: { readonly optional?: boolean | undefined; readonly signal?: AbortSignal | undefined }
): Promise<{ readonly exists: boolean; readonly text: string | null }> {
  return sharedFileWorker.call(
    { kind: 'read-text', path, optional: options?.optional },
    options?.signal
  );
}

export function fileWorkerEnsureWorkspaceKnowledgeConfig(
  input: {
    readonly workspaceRoot: string;
    readonly workspaceId: string;
    readonly workspaceName: string | null;
  },
  signal?: AbortSignal
): Promise<{ readonly knowledgeBaseId: string }> {
  return sharedFileWorker.call(
    {
      kind: 'ensure-workspace-kb-config',
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
    },
    signal
  );
}

export function fileWorkerSearchKnowledgePages(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly query: string;
  },
  signal?: AbortSignal
): Promise<readonly FileWorkerKnowledgeSearchMatch[]> {
  return sharedFileWorker
    .call<{ readonly matches: readonly FileWorkerKnowledgeSearchMatch[] }>(
      {
        kind: 'search-knowledge-pages',
        repoPath: input.repoPath,
        revision: input.revision,
        query: input.query,
      },
      signal
    )
    .then((res) => res.matches);
}
