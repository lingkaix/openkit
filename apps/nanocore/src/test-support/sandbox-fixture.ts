import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, receiveMessageOnPort, type Worker } from 'node:worker_threads';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import type { FixtureWrites } from './sandbox-fixture-worker.js';

let worker: Worker | undefined;
function fixtureWorker(): Worker {
  if (!worker) {
    const { Worker } = process.getBuiltinModule('node:worker_threads');
    const compiled = new URL('./sandbox-fixture-worker.js', import.meta.url);
    const source = new URL('./sandbox-fixture-worker.ts', import.meta.url);
    worker =
      process.env.VITEST === 'true'
        ? new Worker(
            join(tmpdir(), 'nanocore-worker', 'dist', 'test-support', 'sandbox-fixture-worker.js')
          )
        : existsSync(compiled)
          ? new Worker(compiled)
          : new Worker(
              `import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href)}).then(({register})=>{register();return import(${JSON.stringify(source.href)})})`,
              { eval: true }
            );
    worker.unref();
  }
  return worker;
}

/** Start the fixture before the JOIN clock. The measured interval includes each report and write. */
export async function prepareSandboxFixtureWorker() {
  if (!worker) await once(fixtureWorker(), 'message');
}

/** A synchronous fixture call preserves the original transaction and exception assertions. */
export function sandboxFixture(core: CoreDb | string) {
  return function run<K extends keyof FixtureWrites>(
    kind: K,
    input: Parameters<FixtureWrites[K]>[1]
  ): ReturnType<FixtureWrites[K]> {
    const active = fixtureWorker();
    const path = typeof core === 'string' ? core : serverStoragePath(core.dataRoot, 'nanohost');
    const done = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    try {
      active.postMessage({ path, kind, input, done, port: port2 }, [port2]);
      if (Atomics.wait(done, 0, 0, 30000) === 'timed-out') {
        void active.terminate();
        worker = undefined;
        throw new Error('Sandbox fixture timed out: ' + kind);
      }
      const reply = receiveMessageOnPort(port1);
      if (!reply) throw new Error('Missing fixture reply: ' + kind);
      if ('error' in reply.message) throw reply.message.error;
      return reply.message.value;
    } finally {
      port1.close();
    }
  };
}
