import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type KnowledgeMount, KnowledgeMountsSchema } from '@openkit/config-schema';
import { NotebookError } from '../knowledge/notebook-error.js';

/** The sole managed mount shape written by fresh scope Knowledge initialization. */
export function creationManagedKnowledgeMount(knowledgeBaseId: string): KnowledgeMount {
  return { name: 'managed', backend: 'local', root: 'raw', default: true, knowledgeBaseId };
}

/**
 * Single mount-binding validation owner shared across first use and reopen for standing SQLite
 * Knowledge mounts (`user.preferences/default` and `server.runtime/default`).
 *
 * Before first use (`existingKnowledgeBaseId === null`), any pre-existing standing mounts are
 * inconsistent with an absent notebook head and fail closed with `recovery_required` before a
 * second identity can be allocated (a mount never allocates an identity). On reopen, standing
 * mounts must match the authoritative notebook head identity and pass reserved namespace checks.
 */
export async function validateStandingKnowledgeMountsOffMain(input: {
  readonly storedMounts: unknown;
  readonly existingKnowledgeBaseId: string | null;
  readonly assertNamespaces: (mounts: readonly KnowledgeMount[]) => Promise<void>;
}): Promise<readonly KnowledgeMount[] | null> {
  if (input.existingKnowledgeBaseId === null) {
    if (input.storedMounts !== undefined) {
      throw new NotebookError('recovery_required');
    }
    return null;
  }
  let effectiveMounts: readonly KnowledgeMount[];
  try {
    effectiveMounts =
      input.storedMounts === undefined
        ? [creationManagedKnowledgeMount(input.existingKnowledgeBaseId)]
        : KnowledgeMountsSchema.parse(input.storedMounts);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  if (effectiveMounts.some((mount) => mount.knowledgeBaseId !== input.existingKnowledgeBaseId)) {
    throw new NotebookError('recovery_required');
  }
  try {
    await input.assertNamespaces(effectiveMounts);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  return effectiveMounts;
}

/** Applies the same reserved mount namespace rule to canonical scopes and captured export roots. */
export function assertKnowledgeMountNamespaces(
  notebookRoot: string,
  mounts: readonly KnowledgeMount[]
): void {
  if (
    mounts.some(
      (mount) =>
        !mount.default &&
        lstatSync(join(notebookRoot, 'raw', mount.name), { throwIfNoEntry: false })
    )
  )
    throw new NotebookError('recovery_required');
}
