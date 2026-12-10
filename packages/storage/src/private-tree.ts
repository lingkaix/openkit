import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Creates a unique private tree under an already-admitted parent. */
export async function createPrivateTree(parent: string, prefix: string): Promise<string> {
  return mkdtemp(join(parent, prefix));
}

/** Removes only a caller-selected disposable tree, propagating cleanup failure. */
export async function removePrivateTree(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
