import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readRetainedV1 } from '@openkit/protocol';
import {
  BackendWorkspaceHandleReaderSchema,
  WorkerOutputManifestReaderSchema,
  WorkspaceInputSnapshotReaderSchema,
  WorkspaceMaterializationRecordReaderSchema,
} from '@openkit/protocol/retained';
import { pauseRestoredAutomations } from '../storage/automation-storage-ops.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from '../storage/migrate.js';
import { readRecurringOccurrence, readRecurringSchedule } from '../storage/recurring-records.js';
import { readWorkerCheckpointInTx } from '../storage/worker-checkpoint-storage-ops.js';
import {
  readPayload,
  WorkspaceCopyFileError,
  type WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { listExportableAgentEnvironmentPackageSnapshotsInWorker } from './aep-snapshot-worker-ops.js';
import { readKeptExecution, readKeptExecutionStep } from './execution-journal.js';
import { type RuntimeEvidenceRow, runtimeEvidenceFromRow } from './runtime-evidence-v1.js';
import { verifyTranscriptRecord } from './worker-transcript-evidence.js';

type StoredPayload = Parameters<typeof readPayload>[0];
type StoredRecord = { readonly schema_version: number; readonly record_json: string };

/** Tables whose rows name the package that a Worker started with. */
const NAMES_PACKAGE = [
  'workspace_materialization_records',
  'backend_workspace_handles',
  'capability_calls',
] as const;

const workers: WorkspaceRecords = {
  name: 'Worker records',
  tables: [
    'control_executions',
    'control_execution_steps',
    'worker_turn_checkpoints',
    'worker_output_manifests',
    'workspace_input_snapshots',
    'workspace_materialization_records',
    'backend_workspace_handles',
  ],
  paths: ['runtime'],
  verify: async (copy) => {
    for (const row of copy.rows('control_executions')) readKeptExecution(row);
    for (const row of copy.rows('control_execution_steps')) readKeptExecutionStep(row);
    for (const { threadId, turnId } of copy.rows<{
      readonly threadId: string;
      readonly turnId: string;
    }>('worker_turn_checkpoints', 'thread_id AS threadId, turn_id AS turnId'))
      readWorkerCheckpointInTx(copy.tx, copy.workspaceId, threadId, turnId);
    for (const row of copy.rows<StoredPayload>('worker_output_manifests'))
      readPayload(row, WorkerOutputManifestReaderSchema);
    for (const row of copy.rows<StoredPayload>('workspace_input_snapshots'))
      readPayload(row, WorkspaceInputSnapshotReaderSchema);
    for (const row of copy.rows<StoredPayload>('workspace_materialization_records'))
      readPayload(row, WorkspaceMaterializationRecordReaderSchema);
    for (const row of copy.rows<StoredPayload>('backend_workspace_handles'))
      readPayload(row, BackendWorkspaceHandleReaderSchema);

    const packages = await listExportableAgentEnvironmentPackageSnapshotsInWorker({
      workspaceId: copy.workspaceId,
      databasePath: join(copy.root, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
    });
    const known = new Set(packages.map(({ snapshotId }) => snapshotId));
    for (const table of NAMES_PACKAGE)
      for (const { id } of copy.tx.all<{ readonly id: string }>(
        `SELECT DISTINCT package_snapshot_id AS id FROM ${table} WHERE package_snapshot_id IS NOT NULL`
      ))
        if (!known.has(id)) throw new WorkspaceCopyFileError(`The package ${id} is missing.`);
    for (const row of copy.rows<RuntimeEvidenceRow>(
      'runtime_evidence',
      '*, schema_version AS schemaVersion'
    )) {
      const record = runtimeEvidenceFromRow(row);
      if (record.phase === 'transcript-collection')
        verifyTranscriptRecord(
          copy.tx,
          record,
          packages,
          (file) => statSync(copy.requireFile(`evidence/backend/${file}`)).size
        );
    }
  },
};

const automations: WorkspaceRecords = {
  name: 'Automations',
  tables: ['recurring_schedules', 'recurring_occurrences'],
  paths: [],
  restore: ({ copy, now }) => pauseRestoredAutomations(copy.tx, now),
  verify: (copy) => {
    for (const row of copy.rows<StoredRecord>('recurring_schedules'))
      readRetainedV1({ schemaVersion: row.schema_version }, () =>
        readRecurringSchedule(row.record_json)
      );
    for (const row of copy.rows<StoredRecord>('recurring_occurrences'))
      readRetainedV1({ schemaVersion: row.schema_version }, () =>
        readRecurringOccurrence(row.record_json)
      );
  },
};

export const executionCopy: readonly WorkspaceRecords[] = [workers, automations];
