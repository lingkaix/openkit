import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type KnowledgeMount, KnowledgeMountsSchema } from '@openkit/config-schema';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { NotebookError } from '../knowledge/notebook-error.js';

/** An already admitted logical owner; this internal identity lookup grants no content access. */
interface KnowledgeBaseOwner {
  readonly dataRoot: string;
  readonly scope: KnowledgeOwnerScope;
}

/**
 * Retired legacy disk lookup retained solely until `TEST-LEAD` deletes `config/knowledge-base.test.ts`
 * (rc9-live-config-owners-1229). Never reads or creates disk files; always fails closed.
 */
export function readDefaultKnowledgeBaseId(_input: KnowledgeBaseOwner): never {
  throw new NotebookError('recovery_required');
}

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
