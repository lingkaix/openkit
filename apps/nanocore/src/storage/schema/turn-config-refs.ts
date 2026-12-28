import { index, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Exact standing configuration revisions pinned when a Turn is admitted (S2 §4.8).
 *
 * Keyed by `(turn_id, scope_kind, owner_id, kind, instance_id)`. Supplies exact provenance for
 * queued/resumed Turns, consecutive-Turn continuity comparison, and metadata-only OTel correlation
 * (`openkit.config.revision`, `openkit.policy.revision`).
 */
export const turnConfigRefs = sqliteTable(
  'turn_config_refs',
  {
    turnId: text('turn_id').notNull(),
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    documentDigest: text('document_digest').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.turnId, table.scopeKind, table.ownerId, table.kind, table.instanceId],
    }),
    index('turn_config_refs_key_rev_idx').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId
    ),
  ]
);
