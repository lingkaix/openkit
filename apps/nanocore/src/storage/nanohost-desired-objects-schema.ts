import { writeRetainedV1 } from '@openkit/protocol';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Per-target monotonic desired-set revision and last accepted Host Sync coordinates (FORMAT-01, Core store). */
export const hostDesiredRevisions = sqliteTable('host_desired_revisions', {
  targetId: text('target_id').primaryKey().notNull(),
  revision: integer('revision').notNull().default(0),
  lastSyncEpoch: text('last_sync_epoch'),
  lastSyncGeneration: integer('last_sync_generation'),
  lastSyncSeq: integer('last_sync_seq'),
  lastSyncDigest: text('last_sync_digest'),
  untrackedCensusJson: text('untracked_census_json'),
  updatedAt: text('updated_at').notNull(),
  schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
});

/** Backend-neutral durable Core desired objects per Host target (FORMAT-02, Core store). */
export const hostDesiredObjects = sqliteTable(
  'host_desired_objects',
  {
    targetId: text('target_id').notNull(),
    objectId: text('object_id').notNull(),
    kind: text('kind').$type<'image' | 'sandbox' | 'storage' | 'transfer'>().notNull(),
    want: text('want').$type<'run' | 'absent' | 'forget'>().notNull(),
    specJson: text('spec_json').notNull(),
    specDigest: text('spec_digest').notNull(),
    desiredRevision: integer('desired_revision').notNull(),
    /** Monotonic Host exposure level (FORMAT-02): 0 = never emitted, 1 = possibly delivered (emitted in a committed Sync response), 2 = Host reported. */
    everContacted: integer('ever_contacted').$type<0 | 1 | 2>().notNull().default(0),
    originEpochId: text('origin_epoch_id'),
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
    index('host_desired_objects_active_idx').on(
      table.targetId,
      table.forgottenAt,
      table.desiredRevision
    ),
  ]
);

/** Durable content-addressed build-input blobs referenced by desired objects (FORMAT-03, Core store). */
export const hostObjectBlobs = sqliteTable('host_object_blobs', {
  digest: text('digest').primaryKey().notNull(),
  byteLength: integer('byte_length').notNull(),
  contentBase64: text('content_base64').notNull(),
  createdAt: text('created_at').notNull(),
  schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
});

/**
 * Durable Core-to-Native handoff outbox written atomically inside the deciding Core transaction (R8, S4).
 * Carries the full committed projection so Native verifies both Core decision existence and full input/output binding.
 */
export const hostNativeHandoffOutbox = sqliteTable(
  'host_native_handoff_outbox',
  {
    handoffId: text('handoff_id').primaryKey().notNull(),
    targetId: text('target_id').notNull(),
    objectId: text('object_id').notNull(),
    handoffKind: text('handoff_kind')
      .$type<'image-prepared' | 'sandbox-runtime' | 'storage-binding'>()
      .notNull(),
    originalKey: text('original_key').notNull(),
    resultDigest: text('result_digest').notNull(),
    projectionJson: text('projection_json').notNull(),
    state: text('state').$type<'pending' | 'completed'>().notNull().default('pending'),
    createdAt: text('created_at').notNull(),
    completedAt: text('completed_at'),
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
  },
  (table) => [index('host_native_handoff_outbox_pending_idx').on(table.state, table.createdAt)]
);
