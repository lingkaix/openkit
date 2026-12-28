import { resolve } from 'node:path';

const declared = new Set<string>();

/** A case that leaves sidecars on purpose declares the designed shutdown rejection of that root. */
export function declareShutdownRejection(dataRoot: string): void {
  declared.add(resolve(dataRoot));
}

/** Runs every teardown step, then applies the declared-rejection rule to the first failure. */
export async function finishDeclaredShutdown(
  dataRoot: string,
  steps: ReadonlyArray<() => Promise<void>>
): Promise<void> {
  const key = resolve(dataRoot);
  let rejection: unknown;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      rejection ??= error;
    }
  }
  const wasDeclared = declared.delete(key);
  if (rejection !== undefined && !wasDeclared) throw rejection;
}

/** True when any of these roots declared a shutdown rejection; consumes those declarations. */
export function consumeDeclaredShutdownRejections(roots: readonly string[]): boolean {
  let found = false;
  for (const root of roots) {
    if (declared.delete(resolve(root))) found = true;
  }
  return found;
}
