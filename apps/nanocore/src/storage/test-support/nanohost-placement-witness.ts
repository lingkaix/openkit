import type Database from 'better-sqlite3';
import { settleCoreIdleJournal } from '../../runtime/core-journal-records.js';
import {
  executionJournalProcessWitness,
  readExecutionJournalRoot,
  settleExecutionJournalStep,
  writeExecutionJournalIntent,
} from '../../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../../runtime/execution-step-journal.js';
import type { CoreDb } from '../db.js';

type Row = Record<string, unknown>;

/** Reads the complete Core journal snapshot used to prove that a refused mutation wrote nothing. */
export function snapshotPlacementJournalRows(coreDb: CoreDb): Row[] {
  return coreDb.sqlite.prepare('SELECT * FROM control_execution_steps').all() as Row[];
}

/** Changes exactly one placement record's schema version so a test can expose unsupported retained bytes. */
export function writePlacementRecordSchemaVersion(
  sqlite: Database.Database,
  sandboxRuntimeId: string,
  schemaVersion: number
): void {
  const changed = sqlite
    .prepare('UPDATE sandbox_runtime_records SET schema_version = ? WHERE sandbox_runtime_id = ?')
    .run(schemaVersion, sandboxRuntimeId);
  if (changed.changes !== 1)
    throw new Error(`Expected one placement schema write; changed ${changed.changes}.`);
}

/** Copies one placement row as named historical evidence, optionally behind the original rowid order. */
export function clonePlacementRecordHistory(
  sqlite: Database.Database,
  sourceSandboxRuntimeId: string,
  overrides: Row,
  options: { rowId?: number } = {}
): void {
  const source = sqlite
    .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
    .get(sourceSandboxRuntimeId) as Row | undefined;
  if (!source) throw new Error('Missing source placement record.');
  const copy = { ...source, ...overrides };
  const columns = Object.keys(copy);
  const names = options.rowId === undefined ? columns : ['rowid', ...columns];
  const values =
    options.rowId === undefined ? Object.values(copy) : [options.rowId, ...Object.values(copy)];
  sqlite
    .prepare(
      `INSERT INTO sandbox_runtime_records (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`
    )
    .run(...values);
}

/** Reads the placement identity visible to one create operation's unscoped durable history witness. */
export function readPlacementHistoryRuntimeIdForOperation(
  sqlite: Database.Database,
  createOperationId: string
): string | undefined {
  const row = sqlite
    .prepare(
      'SELECT sandbox_runtime_id FROM sandbox_runtime_records WHERE create_operation_id = ? LIMIT 1'
    )
    .get(createOperationId) as { sandbox_runtime_id?: string } | undefined;
  return row?.sandbox_runtime_id;
}

/** Reads the raw physical lifecycle column projection without translating it into a product state. */
export function readPlacementLifecycleColumn(
  sqlite: Database.Database,
  sandboxRuntimeId: string
): Row | undefined {
  return sqlite
    .prepare('SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
    .get(sandboxRuntimeId) as Row | undefined;
}

/** Proves that no Core journal row exists for one preparation work identity. */
export function provePreparationRowAbsent(coreDb: CoreDb, workId: string): void {
  const row = coreDb.sqlite
    .prepare(
      `SELECT 1 FROM control_execution_steps WHERE json_extract(control_json, '$.workId') = ?`
    )
    .get(workId);
  if (row !== undefined) throw new Error('Unexpected durable preparation journal row.');
}

/** Records a prior idle Delete and its linked consumption to exercise retained readers. */
export function recordPlacementIdleDelete(
  coreDb: CoreDb,
  intent: ExecutionJournalIntent,
  fingerprint: string
): void {
  const witness = executionJournalProcessWitness();
  coreDb.sqlite.transaction(() => {
    writeExecutionJournalIntent(coreDb, intent, witness);
    settleCoreIdleJournal(coreDb, intent, 'completed', fingerprint, witness);
  })();
}

/**
 * Writes one unknown idle Delete beside a completed decoy step.
 * The Core journal owner holds the transaction; callers do not open SQLite.
 */
export function recordConflictingPlacementIdleJournal(
  coreDb: CoreDb,
  intent: ExecutionJournalIntent,
  decoy: ExecutionJournalIntent,
  fingerprint: string
): string {
  const witness = executionJournalProcessWitness();
  coreDb.sqlite.transaction(() => {
    writeExecutionJournalIntent(coreDb, intent, witness);
    settleCoreIdleJournal(coreDb, intent, 'unknown', undefined, witness);
    writeExecutionJournalIntent(coreDb, decoy, witness);
    const root = readExecutionJournalRoot(coreDb, intent.execution.ref);
    settleExecutionJournalStep(coreDb, {
      ref: { execution: intent.execution.ref, stepId: decoy.stepId },
      expectedExecutionRevision: root.revision,
      state: 'completed',
      outputRefs: [fingerprint],
      span: {
        ...decoy.span,
        endTimeUnixNano: decoy.span.startTimeUnixNano,
        status: { code: 'OK' },
      },
      nextPhase: 'closing',
      terminalCause: root.terminalCause,
      exclusionRefs: root.exclusionRefs,
    });
  })();
  return witness;
}

/** Settles the original idle Delete after the conflicting decoy is already durable. */
export function settlePlacementIdleJournal(
  coreDb: CoreDb,
  intent: ExecutionJournalIntent,
  fingerprint: string,
  witness: string
): void {
  coreDb.sqlite.transaction(() => {
    settleCoreIdleJournal(coreDb, intent, 'completed', fingerprint, witness);
  })();
}
