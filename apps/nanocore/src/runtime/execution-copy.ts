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
import {
  exportRecurringPortableHistory,
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
} from '../storage/recurring-portable-history.js';
import { retrievalTraceRelativePath } from '../storage/retrieval-traces.js';
import { readWorkerCheckpointInTx } from '../storage/worker-checkpoint-storage-ops.js';
import {
  projected,
  readPayload,
  type WorkspaceCopy,
  WorkspaceCopyFileError,
  type WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { listExportableAgentEnvironmentPackageSnapshotsInWorker } from './aep-snapshot-worker-ops.js';
import {
  readKeptExecution,
  readKeptExecutionStep,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import { type RuntimeEvidenceRow, runtimeEvidenceFromRow } from './runtime-evidence-v1.js';
import { readKeptContext } from './worker-context-format.js';
import { verifyTranscriptRecord } from './worker-transcript-evidence.js';

type StoredPayload = Parameters<typeof readPayload>[0];

/** Tables whose rows name the package that a Worker started with. */
const NAMES_PACKAGE = [
  'workspace_materialization_records',
  'backend_workspace_handles',
  'capability_calls',
] as const;

/** The packages that Workers started with, without secrets. */
const packagesOf = (copy: WorkspaceCopy) =>
  listExportableAgentEnvironmentPackageSnapshotsInWorker({
    workspaceId: copy.workspaceId,
    databasePath: join(copy.root, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
  });

const RUN = 'It directs a run in this deployment. The Turn says what came of it.';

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
    // The packages that Workers started with, as each start names them.
    const named = new Set<string>();
    for (const row of copy.rows('control_execution_steps')) {
      const { definitionVersion, kind, inputRefs } = readKeptExecutionStep(row);
      if (
        definitionVersion === WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION &&
        kind === 'materialize'
      )
        named.add(inputRefs[1]!);
    }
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

    const packages = await packagesOf(copy);
    const known = new Set(packages.map(({ snapshotId }) => snapshotId));
    for (const table of NAMES_PACKAGE)
      for (const { id } of copy.tx.all<{ readonly id: string }>(
        `SELECT DISTINCT package_snapshot_id AS id FROM ${table} WHERE package_snapshot_id IS NOT NULL`
      ))
        named.add(id);
    for (const id of named)
      if (!known.has(id)) throw new WorkspaceCopyFileError(`The package ${id} is missing.`);
    const launches = new Set(packages.map(({ launchId }) => launchId));
    for (const { launchId } of copy.rows<{ readonly launchId: string | null }>(
      'worker_turn_checkpoints',
      'worker_session_id AS launchId'
    ))
      if (launchId && !launches.has(launchId))
        throw new WorkspaceCopyFileError(`The package of the Worker ${launchId} is missing.`);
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
  exports: {
    rows: [
      'worker_turn_checkpoints',
      'worker_output_manifests',
      'workspace_input_snapshots',
      'workspace_materialization_records',
      'backend_workspace_handles',
    ],
    written: ['runtime'],
    write: async (copy, out) =>
      out.lines(
        'records/agent-environment-package-snapshots.jsonl',
        projected(await packagesOf(copy), (record) => ({
          ...record,
          snapshot: record.retainedSnapshot,
        }))
      ),
    leftOut: { control_executions: RUN, control_execution_steps: RUN },
  },
};

const CONTEXT_RECORD = /^threads\/([^/]+)\/turns\/([^/]+)\/context-package\.json$/;
const RETRIEVAL_TRACE = /^threads\/.+\/retrieval-traces\/[^/]+\.json$/;
/** How a checkpoint names the package that its Worker got. */
const CONTEXT_DIGEST = 'ctxpkg_sha256_';

/**
 * What each Worker got to read, and which pages Core found for a Thread.
 *
 * Core writes the record of a package before the Worker starts and after the files. So a package
 * without a record went to no Worker, unless the checkpoint of the Worker names it.
 */
const contexts: WorkspaceRecords = {
  name: 'Context Packages of Workers',
  tables: [],
  paths: ['threads'],
  verify: async (copy) => {
    for (const path of copy.filesBelow('threads')) {
      if (RETRIEVAL_TRACE.test(path))
        readRetainedV1(JSON.parse(copy.readText(path)), (trace) => trace);
      const [, threadId, turnId] = CONTEXT_RECORD.exec(path) ?? [];
      if (!threadId || !turnId) continue;
      const directory = path.slice(0, -'.json'.length);
      const context = readKeptContext(
        copy.readText(path),
        copy.readText(`${directory}/package.json`)
      );
      if (context?.record.threadId !== threadId || context.record.turnId !== turnId)
        throw new WorkspaceCopyFileError(`${path} does not describe the package beside it.`);
      for (const file of context.files) copy.requireBytes(`${directory}/${file.path}`, file);
      const { trace } = context;
      if (!trace) continue;
      const tracePath = retrievalTraceRelativePath(trace.reference);
      // An older record names the trace and not its bytes.
      if (trace.contentDigest) copy.requireBytes(tracePath, { contentDigest: trace.contentDigest });
      else copy.requireFile(tracePath);
    }
    const withContext = new Set(
      (await packagesOf(copy))
        .filter(({ snapshot }) =>
          snapshot.workspace.inputs.some(
            ({ materialization }) => materialization?.slotId === 'context'
          )
        )
        .map(({ launchId }) => launchId)
    );
    for (const { threadId, turnId, launchId, digest } of copy.rows<{
      readonly threadId: string;
      readonly turnId: string;
      readonly launchId: string | null;
      readonly digest: string | null;
    }>(
      'worker_turn_checkpoints',
      'thread_id AS threadId, turn_id AS turnId, worker_session_id AS launchId, context_digest AS digest'
    ))
      if (launchId && withContext.has(launchId) && digest?.startsWith(CONTEXT_DIGEST))
        copy.requireFile(`threads/${threadId}/turns/${turnId}/context-package.json`);
  },
  exports: {
    written: ['threads'],
    write: async (copy, out) => {
      for (const path of copy.filesBelow('threads'))
        await out.file(`workspace-files/${path}`, path);
    },
  },
};

/** Every Automation with the runs that it started or missed, each in a Thread of the Workspace. */
function automationsWithTheirWork({ tx, workspaceId }: WorkspaceCopy) {
  const threads = tx.all<{ readonly id: string }>('SELECT id FROM control_threads');
  const turns = tx.all<{ readonly id: string; readonly threadId: string }>(
    'SELECT id, thread_id AS threadId FROM control_turns'
  );
  return exportRecurringPortableHistory(tx, workspaceId, {
    workspaceId,
    threadIds: new Set(threads.map(({ id }) => id)),
    turns: new Map(turns.map(({ id, threadId }) => [id, threadId])),
  });
}

const automations: WorkspaceRecords = {
  name: 'Automations',
  tables: ['recurring_schedules', 'recurring_occurrences'],
  paths: [],
  restore: ({ copy, now }) => pauseRestoredAutomations(copy.tx, now),
  // A backup keeps an Automation as it is, also when its Thread is not there any more.
  verify: ({ tx, workspaceId }) => {
    exportRecurringPortableHistory(tx, workspaceId);
  },
  exports: {
    written: ['recurring_schedules', 'recurring_occurrences'],
    write: async (copy, out) => {
      const history = automationsWithTheirWork(copy);
      for (const family of ['schedules', 'occurrences', 'expiredRanges'] as const)
        await out.lines(RECURRING_PORTABLE_PATHS[family], history[family], true);
      out.requires(RECURRING_PORTABLE_FEATURE);
    },
  },
};

export const executionCopy: readonly WorkspaceRecords[] = [workers, contexts, automations];
