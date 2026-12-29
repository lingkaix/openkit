import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeMount } from '@openkit/config-schema';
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
