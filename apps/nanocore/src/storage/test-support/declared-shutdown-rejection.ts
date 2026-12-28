import { resolve } from 'node:path';

/** Designed at-rest shutdown rejection (`core-write-entry.ts` AT_REST_UNPROVED). */
const AT_REST_UNPROVED = 'databases not proved closed at rest; the next start recovers them';

const declared = new Set<string>();

/** A case that leaves sidecars on purpose declares the designed shutdown rejection of that root. */
export function declareShutdownRejection(dataRoot: string): void {
  declared.add(resolve(dataRoot));
}

/** True only for the designed at-rest rejection, matched by code and the AT_REST_UNPROVED cause. */
export function isDesignedAtRestRejection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { readonly code?: unknown }).code !== 'unavailable') return false;
  if (error.message === AT_REST_UNPROVED) return true;
  return error.cause instanceof Error && error.cause.message === AT_REST_UNPROVED;
}

/**
 * Runs every teardown step. Forgives a rejection only when it is the designed at-rest rejection
 * and this root declared it. Rethrows every other error, including an at-rest rejection from an
 * undeclared root.
 */
export async function finishDeclaredShutdown(
  dataRoot: string,
  steps: ReadonlyArray<() => Promise<void>>
): Promise<void> {
  const key = resolve(dataRoot);
  const rejections: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      rejections.push(error);
    }
  }
  const wasDeclared = declared.delete(key);
  for (const error of rejections) {
    if (!(wasDeclared && isDesignedAtRestRejection(error))) throw error;
  }
}
