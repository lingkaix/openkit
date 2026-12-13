import { writeRetainedV1 } from '@openkit/protocol';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Per-target monotonic desired-set revision and last accepted Host Sync coordinates (R2, R4). */
export const nanohostDesiredRevisions = sqliteTable('nanohost_desired_revisions', {
  targetId: text('target_id').primaryKey().notNull(),
  revision: integer('revision').notNull().default(0),
  lastSyncEpoch: text('last_sync_epoch'),
  lastSyncGeneration: integer('last_sync_generation'),
  lastSyncSeq: integer('last_sync_seq'),
  lastSyncDigest: text('last_sync_digest'),
  updatedAt: text('updated_at').notNull(),
  schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
});

/** Durable Core desired objects per Host target; sole source of truth for desired snapshots (R4). */
export const nanohostDesiredObjects = sqliteTable(
  'nanohost_desired_objects',
  {
    targetId: text('target_id').notNull(),
    objectId: text('object_id').notNull(),
    kind: text('kind').$type<'image' | 'sandbox' | 'storage' | 'transfer'>().notNull(),
    want: text('want').$type<'run' | 'absent' | 'forget'>().notNull(),
    specJson: text('spec_json').notNull(),
    specDigest: text('spec_digest').notNull(),
    desiredRevision: integer('desired_revision').notNull(),
    settlementMetaJson: text('settlement_meta_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastObservedEpoch: text('last_observed_epoch'),
    lastObservedSeq: integer('last_observed_seq'),
    lastObservedAttempt: integer('last_observed_attempt'),
    lastStatusJson: text('last_status_json'),
    settledAt: text('settled_at'),
    forgottenAt: text('forgotten_at'),
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
  },
  (table) => [
    primaryKey({ columns: [table.targetId, table.objectId] }),
    index('nanohost_desired_objects_active_idx').on(
      table.targetId,
      table.forgottenAt,
      table.desiredRevision
    ),
  ]
);

/** Durable content-addressed build-input blobs referenced by desired objects (FORMAT-03, R4). */
export const nanohostObjectBlobs = sqliteTable('nanohost_object_blobs', {
  digest: text('digest').primaryKey().notNull(),
  byteLength: integer('byte_length').notNull(),
  contentBase64: text('content_base64').notNull(),
  createdAt: text('created_at').notNull(),
  schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
});
