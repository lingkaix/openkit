import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  type EvidenceBundleRecord,
  EvidenceBundleRecordSchema,
  type ServerEvidenceBundleRecord,
  ServerEvidenceBundleRecordSchema,
} from '@openkit/protocol/retained';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { WorkspaceCopy } from '../storage/workspace-copy.js';
import { assertSafeWorkspacePathSegment } from '../storage/workspace-path-segment.js';

/** Exact existing SQL projection shared by retained EvidenceBundle readers. */
interface EvidenceBundleRow {
  readonly schema_version: number;
  readonly evidence_bundle_id: string;
  readonly workspace_id: string | null;
  readonly thread_id: string | null;
  readonly goal_id: string | null;
  readonly turn_id: string | null;
  readonly launch_id: string | null;
  readonly backend_type: string | null;
  readonly source_kind: string;
  readonly summary: string;
  readonly raw_evidence_refs_json: string;
  readonly redacted_evidence_refs_json: string;
  readonly content_digests_json: string;
  readonly retention_class: EvidenceBundleRecord['retentionClass'];
  readonly sensitivity_class: EvidenceBundleRecord['sensitivityClass'];
  readonly import_status: EvidenceBundleRecord['importStatus'];
  readonly required_features_json: string;
  readonly created_at: string;
}

/**
 * Records one pre-normalized workspace evidence bundle.
 *
 * @param workspaceDb Workspace database that owns the bundle.
 * @param record Product-safe evidence bundle record.
 * @returns Stored evidence bundle read model.
 */
export function recordWorkspaceEvidenceBundle(
  workspaceDb: WorkspaceDb,
  record: EvidenceBundleRecord
): EvidenceBundleRecord {
  const parsed = EvidenceBundleRecordSchema.parse(record);
  return insertEvidenceBundle(workspaceDb, parsed);
}

/** Keeps bundle-owned directories separate from the shared immutable content namespace. */
export function assertEvidenceBundleDirectoryId(id: string): void {
  assertSafeWorkspacePathSegment(id, 'Evidence bundle id');
  if (id === 'sha256') {
    throw new Error('Reserved evidence bundle id: sha256.');
  }
}

const bundleColumns = `schema_version, evidence_bundle_id, workspace_id, thread_id, goal_id, turn_id,
  launch_id, backend_type, source_kind, summary, raw_evidence_refs_json, redacted_evidence_refs_json,
  content_digests_json, retention_class, sensitivity_class, import_status, required_features_json, created_at`;
const bundleById = `SELECT ${bundleColumns} FROM evidence_bundles WHERE evidence_bundle_id = ?`;

function readEvidenceBundleRow(
  db: Pick<CoreDb, 'sqlite'>,
  id: string
): EvidenceBundleRow | undefined {
  return db.sqlite.prepare(bundleById).get(id) as EvidenceBundleRow | undefined;
}

/** Retention and closure both need every status, including expired bundles under legal hold. */
export function listWorkspaceEvidenceBundles(tx: StorageReadTx, workspaceId: string) {
  return tx
    .all<EvidenceBundleRow>(
      `SELECT ${bundleColumns} FROM evidence_bundles WHERE workspace_id = ? ORDER BY created_at, evidence_bundle_id`,
      workspaceId
    )
    .map((row) => evidenceBundleFromRow(row));
}

/** Keep observation bodies outside the index and check the audience before decoding each record. */
export function listVisibleEvidenceBundles(
  tx: StorageReadTx,
  mayRead: (threadId: string | null) => boolean
) {
  return tx
    .all<EvidenceBundleRow>(
      `SELECT ${bundleColumns} FROM evidence_bundles WHERE source_kind <> 'work-observation-body'
      ORDER BY created_at, evidence_bundle_id`
    )
    .filter((row) => mayRead(row.thread_id))
    .map((row) => evidenceBundleFromRow(row));
}

/** The copy verifier checks even a record that names the wrong Workspace. */
export function* evidenceBundlesInCopy(copy: WorkspaceCopy) {
  for (const row of copy.rows<EvidenceBundleRow>('evidence_bundles'))
    yield evidenceBundleFromRow(row);
}

export function readWorkspaceEvidenceBundleInTx(tx: StorageReadTx, id: string) {
  const row = tx.get<EvidenceBundleRow>(bundleById, id);
  return row ? evidenceBundleFromRow(row) : null;
}

export function bundleCreatedAt(tx: StorageReadTx, id: string): string | null {
  return (
    tx.get<{ readonly created_at: string }>(
      'SELECT created_at FROM evidence_bundles WHERE evidence_bundle_id = ?',
      id
    )?.created_at ?? null
  );
}

/** Stores one Workspace evidence bundle in the transaction of the record that it proves. */
export function recordEvidenceBundleInTx(
  tx: StorageWriteTx,
  record: EvidenceBundleRecord
): EvidenceBundleRecord {
  const prepare = (sql: string) => ({
    get: (...params: unknown[]) => tx.get(sql, ...params),
    run: (...params: unknown[]) => tx.run(sql, ...params),
  });
  return insertEvidenceBundle(
    { scope: 'workspace', sqlite: { prepare } } as unknown as EvidenceBundleDb,
    EvidenceBundleRecordSchema.parse(record)
  );
}

type EvidenceBundleDb = WorkspaceDb | CoreDb;

/** Stores one exact known EvidenceBundle without changing original replay or scope semantics. */
function insertEvidenceBundle<T extends EvidenceBundleRecord | ServerEvidenceBundleRecord>(
  db: EvidenceBundleDb,
  record: T
): T {
  assertEvidenceBundleDirectoryId(record.id);
  const existingRow = readEvidenceBundleRow(db, record.id);
  if (existingRow) {
    const existing = evidenceBundleFromRow(existingRow, db.scope !== 'workspace') as T;
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new Error(`Evidence bundle replay conflict: ${record.id}`);
    }
    return existing;
  }
  db.sqlite
    .prepare(
      `INSERT INTO evidence_bundles (
        schema_version,
        evidence_bundle_id,
        workspace_id,
        thread_id,
        goal_id,
        turn_id,
        launch_id,
        backend_type,
        source_kind,
        summary,
        raw_evidence_refs_json,
        redacted_evidence_refs_json,
        content_digests_json,
        retention_class,
        sensitivity_class,
        import_status,
        required_features_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      writeRetainedV1(record).schemaVersion,
      record.id,
      record.workspaceId ?? null,
      record.threadId,
      record.goalId,
      record.turnId,
      record.launchId,
      record.backendType,
      record.sourceKind,
      record.summary,
      JSON.stringify(record.rawEvidenceRefs),
      JSON.stringify(record.redactedEvidenceRefs),
      JSON.stringify(record.contentDigests),
      record.retentionClass,
      record.sensitivityClass,
      record.importStatus,
      JSON.stringify(record.requiredFeatures),
      record.createdAt
    );

  return record;
}

/** Decodes the original retained EvidenceBundle format for its existing scope. */
function evidenceBundleFromRow(row: EvidenceBundleRow): EvidenceBundleRecord;
function evidenceBundleFromRow(
  row: EvidenceBundleRow,
  server: boolean
): EvidenceBundleRecord | ServerEvidenceBundleRecord;
function evidenceBundleFromRow(
  row: EvidenceBundleRow,
  server = false
): EvidenceBundleRecord | ServerEvidenceBundleRecord {
  readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
  return (server ? ServerEvidenceBundleRecordSchema : EvidenceBundleRecordSchema).parse({
    id: row.evidence_bundle_id,
    ...(server ? { owner: { kind: 'server' } } : { workspaceId: row.workspace_id }),
    threadId: row.thread_id,
    goalId: row.goal_id,
    turnId: row.turn_id,
    launchId: row.launch_id,
    backendType: row.backend_type,
    sourceKind: row.source_kind,
    summary: row.summary,
    rawEvidenceRefs: JSON.parse(row.raw_evidence_refs_json) as unknown,
    redactedEvidenceRefs: JSON.parse(row.redacted_evidence_refs_json) as unknown,
    contentDigests: JSON.parse(row.content_digests_json) as unknown,
    retentionClass: row.retention_class,
    sensitivityClass: row.sensitivity_class,
    importStatus: row.import_status,
    requiredFeatures: JSON.parse(row.required_features_json) as unknown,
    createdAt: row.created_at,
  });
}
