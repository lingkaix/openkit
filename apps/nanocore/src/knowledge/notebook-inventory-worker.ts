import { parentPort } from 'node:worker_threads';
import { KnowledgeNotebook } from './notebook.js';
import type { NotebookInventoryRequest } from './notebook-inventory.js';

/** Run the original Git and decoding policy here. Only immutable content can leave this worker. */
parentPort!.on('message', async ({ repositoryPath, revision, reply }: NotebookInventoryRequest) => {
  try {
    reply.postMessage(await KnowledgeNotebook.loadInventory(repositoryPath, revision));
  } catch {
    // A closed port without content reports recovery_required without passing Git diagnostics.
  } finally {
    reply.close();
  }
});
