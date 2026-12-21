import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const registryKey = Symbol.for('openkit.vitest-temporary-directory-registry');
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * One registry per process coordinates every active setup, whether the runner loads this
 * module once or once per project. Exactly one listener set exists at a time, so counting
 * outside owners is exact: reclamation runs first, and when no outside listener owns the
 * signal the original termination is reproduced once. A second setup never counts as an
 * independent exit owner.
 */
function registry() {
  const existing = globalThis[registryKey];
  if (existing) return existing;
  const created = { roots: new Map(), handlers: [] };
  const reclaimAll = () => {
    for (const [root, identity] of created.roots) {
      const current = lstatSync(root, { throwIfNoEntry: false });
      if (current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  };
  created.reclaimAll = reclaimAll;
  created.handlers = signals.map((signal) => {
    const handler = () => {
      reclaimAll();
      if (process.listenerCount(signal) > 1) return;
      process.removeListener(signal, handler);
      process.kill(process.pid, signal);
    };
    process.prependListener(signal, handler);
    return [signal, handler];
  });
  process.on('exit', reclaimAll);
  globalThis[registryKey] = created;
  return created;
}

function release(shared, root) {
  shared.roots.delete(root);
  if (shared.roots.size > 0) return;
  process.removeListener('exit', shared.reclaimAll);
  for (const [signal, handler] of shared.handlers) process.removeListener(signal, handler);
  if (globalThis[registryKey] === shared) delete globalThis[registryKey];
}

/** Isolate worker fixtures for one invocation and reclaim them after success, failure or termination. */
export default function setup() {
  const names = ['TMPDIR', 'TMP', 'TEMP'];
  const previous = names.map((name) => process.env[name]);
  const root = mkdtempSync(join(tmpdir(), 'openkit-vitest-'));
  const identity = lstatSync(root);
  for (const name of names) process.env[name] = root;
  const shared = registry();
  shared.roots.set(root, { dev: identity.dev, ino: identity.ino });
  // A caller can replace the path while workers run; ownership does not transfer.
  const reclaim = () => {
    const current = lstatSync(root, { throwIfNoEntry: false });
    if (current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino) {
      rmSync(root, { recursive: true, force: true });
    }
  };
  return () => {
    try {
      reclaim();
    } finally {
      release(shared, root);
      for (const [index, name] of names.entries()) {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      }
    }
  };
}
