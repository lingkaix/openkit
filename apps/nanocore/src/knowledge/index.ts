import type { publishScopedNotebook } from './scoped-notebook-publication.js';

/** P14: the scoped Notebook publisher bound to the owner's authenticated context. */
export interface KnowledgePort {
  publishNotebook(
    change: Parameters<typeof publishScopedNotebook>[1]
  ): ReturnType<typeof publishScopedNotebook>;
}
