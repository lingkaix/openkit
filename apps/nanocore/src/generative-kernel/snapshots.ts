import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { LightAppSnapshot } from '@openkit/app-api-schemas';
import {
  compareCodeUnits,
  readRetainedV1,
  TimestampSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { LIGHT_APP_KERNEL_FORMAT_VERSION } from '@openkit/protocol/retained';
import { syncCanonicalDirectory } from '@openkit/storage';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { writeDurableFile } from '../storage/app-db.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { lightAppRoot } from '../storage/fs-layout.js';
import type { AppMetadataRow } from './app-model.js';

import { KernelCommandError } from './errors.js';

// Recovery metadata versions its own grammar, independently of the API and copied SQLite format.
export const StoredLightAppSnapshotV1Schema = z.object({
  snapshotId: z.string().uuid(),
  createdAt: TimestampSchema,
  reason: z.enum(['definition-migration', 'kernel-format-migration']),
  appRevision: z.number().int().positive(),
  schemaRevision: z.number().int().positive(),
  definitionVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  kernelFormatVersion: z.literal(LIGHT_APP_KERNEL_FORMAT_VERSION),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** The backup thread can write only a private copy. The registered update publishes it. */
export interface SnapshotRequest {
  dataRoot: string;
  workspaceId: string;
  appId: string;
  snapshotId: string;
  deadline: number;
  restoreId?: string | undefined;
}
/** Rebuilding 16.54 MB took 234–254 ms versus 824–884 ms for 44.66 MB, so both copies have the same limit to keep restore and undo well below one second in the shared worker. */
export const MAX_RESTORE_BYTES = 16 * 1024 * 1024;
export const SnapshotProofSchema = z.strictObject({
  identity: z.string().regex(/^\d+:\d+$/),
  bytes: z.int().positive(),
  mtimeMs: z.number(),
  lastEvent: z.string().min(1),
  highestSchemaRevision: z.int().positive(),
  restore: z
    .strictObject({
      identity: z.string(),
      bytes: z.int().positive().max(MAX_RESTORE_BYTES),
      ctimeMs: z.number(),
      metadata: StoredLightAppSnapshotV1Schema,
    })
    .optional(),
  metadata: StoredLightAppSnapshotV1Schema,
});
export type SnapshotProof = z.output<typeof SnapshotProofSchema>;

export function snapshotStage({
  dataRoot,
  workspaceId,
  appId,
  snapshotId,
}: Omit<SnapshotRequest, 'deadline'>) {
  return join(
    dirname(dirname(lightAppRoot(dataRoot, workspaceId, appId))),
    `.app-copy-${snapshotId}`,
    'copy'
  );
}

export function publishSnapshot(
  dataRoot: string,
  tx: StorageReadTx,
  app: AppMetadataRow,
  proof: SnapshotProof
) {
  const { metadata } = proof;
  const { workspaceId, appId } = app;
  const { snapshotId } = metadata;
  const stage = snapshotStage({ dataRoot, workspaceId, appId, snapshotId });
  const file = lstatSync(stage);
  if (
    !file.isFile() ||
    realpathSync(stage) !== stage ||
    file.size !== proof.bytes ||
    file.mtimeMs !== proof.mtimeMs ||
    proof.identity !== `${file.dev}:${file.ino}`
  )
    throw new KernelCommandError('unavailable', 'The verified snapshot changed.');
  // Record changes do not advance the app revision. Their Audit events do advance the head.
  const last = tx.get<{ id: string }>(
    'SELECT audit_event_id AS id FROM audit_events ORDER BY rowid DESC LIMIT 1'
  );
  if (
    metadata.appRevision !== app.appRevision ||
    metadata.schemaRevision !== app.schemaRevision ||
    metadata.definitionVersion !== app.schemaDigest ||
    last?.id !== proof.lastEvent
  )
    throw new KernelCommandError('schema_stale', 'The app changed during backup.');
  const root = snapshotRoot(dataRoot, workspaceId, appId);
  mkdirSync(root, { recursive: true });
  if (realpathSync(root) !== root)
    throw new KernelCommandError('unavailable', 'Invalid snapshot path.');
  const destination = join(root, `${snapshotId}.sqlite`);
  if (lstatSync(destination, { throwIfNoEntry: false }))
    throw new KernelCommandError('recovery_required', 'Snapshot already exists.');
  syncCanonicalDirectory(dirname(root));
  renameSync(stage, destination);
  syncCanonicalDirectory(root);
  writeDurableFile(
    join(root, `${snapshotId}.json`),
    `${JSON.stringify(writeRetainedV1(metadata))}\n`
  );
}

/**
 * Lists published recovery copies without opening or migrating app authority.
 *
 * @param dataRoot Data root.
 * @param workspaceId Owning Workspace.
 * @param appId App identity.
 * @returns Published recovery metadata.
 */
export function readLightAppSnapshots(
  dataRoot: string,
  workspaceId: string,
  appId: string
): LightAppSnapshot[] {
  const root = snapshotRoot(dataRoot, workspaceId, appId);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
    .map((name) => {
      const metadata = readRetainedV1(JSON.parse(readFileSync(join(root, name), 'utf8')), (value) =>
        StoredLightAppSnapshotV1Schema.parse(value)
      );
      if (`${metadata.snapshotId}.json` !== name) {
        throw new KernelCommandError(
          'unavailable',
          'Snapshot identity does not match its metadata.'
        );
      }
      return metadata;
    })
    .sort(
      (left, right) =>
        compareCodeUnits(left.createdAt, right.createdAt) ||
        compareCodeUnits(left.snapshotId, right.snapshotId)
    );
}

/**
 * Reads and verifies the exact bytes of one explicitly selected recovery copy.
 *
 * @param dataRoot Data root.
 * @param workspaceId Owning Workspace.
 * @param appId App identity.
 * @param snapshotId Selected recovery copy.
 * @returns Verified bytes and metadata.
 */
export function readLightAppSnapshot(
  dataRoot: string,
  workspaceId: string,
  appId: string,
  snapshotId: string
): { bytes: Buffer; metadata: LightAppSnapshot } {
  const metadata = readLightAppSnapshots(dataRoot, workspaceId, appId).find(
    (snapshot) => snapshot.snapshotId === snapshotId
  );
  if (!metadata) throw new KernelCommandError('not_found', 'App snapshot was not found.');
  const bytes = readFileSync(
    join(snapshotRoot(dataRoot, workspaceId, appId), `${metadata.snapshotId}.sqlite`)
  );
  if (sqliteDigest(bytes) !== metadata.digest) {
    throw new KernelCommandError('unavailable', 'App snapshot digest does not match.');
  }
  return { bytes, metadata };
}

/** Returns the directory owned by one app's recovery copies. */
export function snapshotRoot(dataRoot: string, workspaceId: string, appId: string): string {
  return join(lightAppRoot(dataRoot, workspaceId, appId), 'snapshots');
}

/** Returns a SHA-256 digest of exact SQLite bytes. */
function sqliteDigest(bytes: Buffer): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Checks a restored candidate before publication, including relational integrity. */
export function assertSnapshotIntegrity(sqlite: Database.Database): void {
  if (sqlite.pragma('quick_check', { simple: true }) !== 'ok') {
    throw new KernelCommandError('unavailable', 'App snapshot failed integrity checks.');
  }
  assertSnapshotRelations(sqlite);
}

/** Checks relational integrity after the App read owner has checked SQLite integrity. */
export function assertSnapshotRelations(sqlite: Database.Database): void {
  if ((sqlite.pragma('foreign_key_check') as unknown[]).length !== 0) {
    throw new KernelCommandError('unavailable', 'App snapshot failed integrity checks.');
  }
}
