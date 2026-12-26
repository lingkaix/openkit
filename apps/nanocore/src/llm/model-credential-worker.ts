import { parentPort } from 'node:worker_threads';
import { containsModelCredential, type ModelTextCheck } from './model-credential-check.js';

// The reply port closes without a verdict if this worker exits. No exception or content crosses back.
parentPort?.on('message', ({ bytes, variants, reply }: ModelTextCheck) => {
  try {
    reply.postMessage(containsModelCredential(Buffer.from(bytes).toString('utf16le'), variants));
  } catch {
    // A failed search is a gap, including when the JSON reader cannot finish.
  } finally {
    reply.close();
  }
});
