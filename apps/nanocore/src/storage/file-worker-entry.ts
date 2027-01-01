import { parentPort } from 'node:worker_threads';
import { configFileHandlers } from '../config/file-handlers.js';
import { historyFileHandlers } from '../history/file-handlers.js';
import { knowledgeFileHandlers } from '../knowledge/file-handlers.js';
import { runtimeFileHandlers } from '../runtime/file-handlers.js';
import { vaultFileHandlers } from '../vault/file-handlers.js';
import type { VaultStepAnswer } from '../vault/vault-steps.js';
import { workspaceFileHandlers } from '../workspace/file-handlers.js';
import { ControlStoreBusyError } from './control-store-errors.js';
import { storageFileHandlers } from './file-handlers.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileRequest,
  FileWorkerCancelMessage,
  FileWorkerReply,
} from './file-worker-protocol.js';

// Only the worker loads these implementations. Reject an ambiguous name before accepting work.
const owners = [
  storageFileHandlers,
  knowledgeFileHandlers,
  workspaceFileHandlers,
  runtimeFileHandlers,
  configFileHandlers,
  historyFileHandlers,
  vaultFileHandlers,
] as const;

type Request = FileRequest<(typeof owners)[number]>;
type Handler = (request: Request, signal: AbortSignal) => unknown;
const handlers = new Map<string, Handler>();
for (const owner of owners) {
  for (const [kind, handler] of Object.entries(owner)) {
    if (kind === 'cancel-task' || handlers.has(kind)) {
      throw new Error(`Duplicate file operation "${kind}".`);
    }
    // The wire discriminator selects exactly this handler's input.
    handlers.set(kind, handler as Handler);
  }
}

async function dispatch(request: Request, signal: AbortSignal): Promise<unknown> {
  const handler = handlers.get(request.kind);
  if (!handler) throw new WorkerTaskError('invalid_request', 'Unknown file operation.');
  return handler(request, signal);
}

/** What failed. The text of a file system error ends with its call and its paths, and an answer shows no path (A-PRT-122). */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return 'File worker operation failed.';
  const { syscall } = error as NodeJS.ErrnoException;
  return syscall ? (error.message.split(`, ${syscall}`)[0] ?? '') : error.message;
}

if (parentPort) {
  const port = parentPort;
  const activeTaskControllers = new Map<number, AbortController>();
  port.on('message', (message: Request | FileWorkerCancelMessage) => {
    if (message.kind === 'cancel-task') {
      activeTaskControllers.get(message.targetId)?.abort();
      return;
    }
    const controller = new AbortController();
    activeTaskControllers.set(message.id, controller);
    void dispatch(message, controller.signal)
      .then((value) => {
        const reply: FileWorkerReply = { id: message.id, ok: true, value };
        // A secret moves to the asking thread, and no copy of it stays here.
        const secret = message.kind === 'vault' ? (value as VaultStepAnswer).secret : undefined;
        port.postMessage(reply, secret ? [secret.buffer] : []);
      })
      .catch((error: unknown) => {
        const reply: FileWorkerReply = controller.signal.aborted
          ? { id: message.id, ok: false, code: 'io_error', message: 'File operation aborted.' }
          : error instanceof WorkerTaskError
            ? { id: message.id, ok: false, code: error.code, message: error.message }
            : error instanceof ControlStoreBusyError
              ? { id: message.id, ok: false, code: 'storage_busy' }
              : {
                  id: message.id,
                  ok: false,
                  code: 'io_error',
                  message: messageOf(error),
                };
        port.postMessage(reply);
      })
      .finally(() => {
        activeTaskControllers.delete(message.id);
      });
  });
}
