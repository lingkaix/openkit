import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { redactInternalAgentText } from '../internal-agents/redaction.js';

/** Check a complete original string and its JSON escapes without changing retained bytes. */
export function containsModelCredential(entry: string, variants: readonly string[]): boolean {
  const decoded = entry.replace(
    /\\u([0-9a-f]{4})|\\(["\\/bfnrt])/gi,
    (_match, unicode: string | undefined, escaped: string) =>
      unicode
        ? String.fromCharCode(Number.parseInt(unicode, 16))
        : (JSON.parse(`"\\${escaped}"`) as string)
  );
  return (
    variants.some(
      (secret) => entry.includes(secret) || (decoded !== entry && decoded.includes(secret))
    ) ||
    redactInternalAgentText(entry) !== entry ||
    (decoded !== entry && redactInternalAgentText(decoded) !== decoded)
  );
}

export interface ModelTextCheck {
  readonly bytes: ArrayBuffer;
  readonly variants: readonly string[];
  readonly reply: MessagePort;
}

let reader: Worker | undefined;

/** A long notebook read can occupy the shared file worker for the entire model request. */
function modelTextReader(): Worker {
  if (reader) return reader;
  let worker: Worker;
  if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
    worker = new Worker(
      join(tmpdir(), 'nanocore-worker', 'dist', 'llm', 'model-credential-worker.js')
    );
  } else if (import.meta.url.endsWith('.ts')) {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
    const entry = new URL('./model-credential-worker.ts', import.meta.url).href;
    worker = new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entry)}); });`,
      { eval: true }
    );
  } else {
    worker = new Worker(new URL('./model-credential-worker.js', import.meta.url));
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

/** Transfer one exact UTF-16 string. Only a complete search may return a boolean. */
export function checkLargeModelText(
  bytes: ArrayBuffer,
  variants: readonly string[],
  signal: AbortSignal
): Promise<boolean> {
  signal.throwIfAborted();
  const worker = modelTextReader();
  const { port1, port2 } = new MessageChannel();
  return new Promise<boolean>((resolve, reject) => {
    const finish = (result?: unknown) => {
      signal.removeEventListener('abort', stop);
      port1.off('close', finish);
      port1.close();
      if (typeof result === 'boolean') resolve(result);
      else reject(new Error('Model content check unavailable.'));
    };
    const stop = () => {
      if (reader === worker) {
        reader = undefined;
        void worker.terminate();
      }
      finish();
    };
    signal.addEventListener('abort', stop, { once: true });
    port1.once('message', finish);
    port1.once('messageerror', finish);
    port1.once('close', finish);
    try {
      worker.postMessage({ bytes, variants, reply: port2 } satisfies ModelTextCheck, [
        bytes,
        port2,
      ]);
    } catch {
      port2.close();
      finish();
    }
  });
}
