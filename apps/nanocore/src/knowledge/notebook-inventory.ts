import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import type { KnowledgeNotebook } from './notebook.js';
import { NotebookError } from './notebook-error.js';

export interface NotebookInventoryRequest {
  readonly repositoryPath: string;
  readonly revision: string;
  readonly reply: MessagePort;
}

type Inventory = Awaited<ReturnType<typeof KnowledgeNotebook.loadInventory>>;
let reader: Worker | undefined;

/** Only the worker is shared. Each reply port belongs to one physical repository and revision. */
function inventoryReader(): Worker {
  if (reader) return reader;
  let worker: Worker;
  if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
    worker = new Worker(
      join(tmpdir(), 'nanocore-worker', 'dist', 'knowledge', 'notebook-inventory-worker.js')
    );
  } else if (import.meta.url.endsWith('.ts')) {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
    const entry = new URL('./notebook-inventory-worker.ts', import.meta.url).href;
    worker = new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entry)}); });`,
      { eval: true }
    );
  } else {
    worker = new Worker(new URL('./notebook-inventory-worker.js', import.meta.url));
  }
  const release = () => {
    if (reader === worker) reader = undefined;
  };
  worker.once('error', release);
  worker.once('exit', release);
  worker.unref();
  reader = worker;
  return worker;
}

/** A worker exit closes the transferred port, refusing the read without a synchronous fallback. */
export function readNotebookInventory(
  repositoryPath: string,
  revision: string
): Promise<Inventory> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const fail = () => {
      port1.off('close', fail);
      port1.close();
      reject(new NotebookError('recovery_required'));
    };
    port1.once('message', (inventory: Inventory) => {
      port1.off('close', fail);
      port1.close();
      resolve(inventory);
    });
    port1.once('messageerror', fail);
    port1.once('close', fail);
    try {
      inventoryReader().postMessage(
        { repositoryPath, revision, reply: port2 } satisfies NotebookInventoryRequest,
        [port2]
      );
    } catch {
      port2.close();
      fail();
    }
  });
}
