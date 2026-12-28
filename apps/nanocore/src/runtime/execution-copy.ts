import { dirname, join } from 'node:path';
import { readRetainedV1 } from '@openkit/protocol';
import {
  WorkerOutputManifestReaderSchema,
  WorkspaceInputSnapshotReaderSchema,
  WorkspaceMaterializationRecordReaderSchema,
} from '@openkit/protocol/retained';
import { decodeTurnRow } from '../history/history-records.js';
import { losesKnowledge } from '../history/retained-work-metadata-v1.js';
import { retrievalTraceRelativePath, traceReference } from '../knowledge/retrieval-traces.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from '../storage/migrate.js';
import {
  projected,
  readPayload,
  type WorkspaceCopy,
  WorkspaceCopyFileError,
  type WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { listExportableAgentEnvironmentPackageSnapshotsInWorker } from './aep-snapshot-worker-ops.js';
import { pauseRestoredAutomations } from './automation-storage-ops.js';
import {
  readKeptExecution,
  readKeptExecutionStep,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import { expectWorkerFile } from './kept-worker-files.js';
import {
  exportRecurringPortableHistory,
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
} from './recurring-portable-history.js';
import { type RuntimeEvidenceRow, runtimeEvidenceFromRow } from './runtime-evidence-v1.js';
import {
  listTakenContextsInTx,
  readWorkerCheckpointInTx,
} from './worker-checkpoint-storage-ops.js';
import { contextPathRef, readContextRemains, readKeptContext } from './worker-context-format.js';
import { verifyTranscriptRecord } from './worker-transcript-evidence.js';

type StoredPayload = Parameters<typeof readPayload>[0];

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

    const packages = await packagesOf(copy);
    const known = new Set(packages.map(({ snapshotId }) => snapshotId));
    for (const { id } of copy.tx.all<{ readonly id: string }>(
      `SELECT DISTINCT package_snapshot_id AS id
       FROM workspace_materialization_records
       WHERE package_snapshot_id IS NOT NULL`
    ))
      named.add(id);
    // Carried post-backup capability_calls survive restore (`restoreGatewayHistoryInTx`) even
    // though their rolled-back Worker launches and AEP snapshot files are not part of this copy.
    // Use durable T1 start commits (`lifecycle_original_commits`, `edge_id = 'T1'`) rather than
    // checkpoint absence to separate Turns that never started in this copy (queued at hot capture)
    // from Turns that started here:
    // - Turn in `control_turns` without a T1 commit: never started here -> calls are carried.
    // - Turn with a T1 commit and no bound checkpoint (missing or null `worker_session_id`):
    //   started here without a bound launch -> calls stay required.
    // - Turn with a T1 commit and a bound checkpoint: require calls matching a bound launch (or
    //   with null `launch_id`), keeping carried post-backup retry launches exempt.
    for (const { id } of copy.tx.all<{ readonly id: string }>(
      `SELECT DISTINCT c.package_snapshot_id AS id
       FROM capability_calls c
       WHERE c.package_snapshot_id IS NOT NULL
         AND (
           (c.turn_id IS NULL AND (
             c.launch_id IS NULL
             OR EXISTS (
               SELECT 1 FROM worker_turn_checkpoints w
               WHERE w.worker_session_id = c.launch_id
             )
           ))
           OR (
             c.turn_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM control_turns t WHERE t.id = c.turn_id)
             AND EXISTS (
               SELECT 1 FROM lifecycle_original_commits l
               WHERE l.owner_module = 'History'
                 AND l.object_name = 'Turn'
                 AND l.edge_id = 'T1'
                 AND (
                   l.original_key GLOB ('turn:T1:' || c.turn_id || ':*')
                   OR l.request_id = c.turn_id
                 )
             )
             AND (
               c.launch_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM worker_turn_checkpoints w
                 WHERE w.worker_session_id = c.launch_id
               )
               OR NOT EXISTS (
                 SELECT 1 FROM worker_turn_checkpoints w
                 WHERE w.turn_id = c.turn_id
                   AND w.worker_session_id IS NOT NULL
               )
             )
           )
         )`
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
        verifyTranscriptRecord(copy.tx, record, packages, (file, contentDigest) => {
          const path = `evidence/backend/${file}`;
          return copy.stateOf(path, { contentDigest }) === 'whole'
            ? copy.measure(path)!.byteLength
            : null;
        });
    }
  },
  exports: {
    rows: [
      'worker_turn_checkpoints',
      'worker_output_manifests',
      'workspace_input_snapshots',
      'workspace_materialization_records',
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

const RETRIEVAL_TRACE = /^threads\/.+\/retrieval-traces\/[^/]+\.json$/;

/** What Core keeps for one Turn: the package of its Worker, and what its searches found. */
const KEPT_FOR_TURN =
  /^threads\/([^/]+)\/turns\/([^/]+)\/(?:(context-package)(?:\.json|\/.+)|retrieval-traces\/[^/]+\.json)$/;

/** The digests of what Core placed as the context of each Turn, one for every launch. */
function placedContextsOf(
  packages: Awaited<ReturnType<typeof packagesOf>>
): Map<string, Set<string>> {
  const placed = new Map<string, Set<string>>();
  for (const { turnId, snapshot } of packages)
    for (const { materialization } of snapshot.workspace.inputs) {
      if (materialization?.slotId !== 'context') continue;
      const digests = placed.get(turnId) ?? new Set();
      placed.set(turnId, digests);
      if (typeof materialization.contentDigest === 'string')
        digests.add(materialization.contentDigest);
    }
  return placed;
}

/**
 * What each Worker got to read, and which pages Core found for a Thread.
 *
 * A package counts from the moment that its Worker took it. Its record, its index and its files lie
 * outside the database and can be lost, so a copy looks for all of them with their bytes. It names
 * what is lost of a Worker whose work ended, and refuses for a Worker that can still need the file.
 * What Core only placed for a Worker that never started is copied as it is.
 */
const contexts: WorkspaceRecords = {
  name: 'Context Packages of Workers',
  tables: [],
  paths: ['threads'],
  verify: async (copy) => {
    const packages = await packagesOf(copy);
    const placedContexts = placedContextsOf(packages);
    const packaged = new Set(packages.map(({ turnId }) => turnId));
    /** The Thread of each Turn that a Worker did. Agents inside Core also keep searches in a Turn. */
    const workerTurns = new Map<string, string>();
    /** Turns whose index is proven, so that it names every file of the package. */
    const indexed = new Set<string>();
    /** Traces that hold the bytes of their record. */
    const whole = new Set<string>();
    for (const { threadId, turnId, digest } of listTakenContextsInTx(copy.tx)) {
      if (!digest && !packaged.has(turnId)) continue;
      workerTurns.set(turnId, threadId);
      const directory = contextPathRef(threadId, turnId);
      const recordPath = `${directory}.json`;
      const indexPath = `${directory}/package.json`;
      const placed = placedContexts.get(turnId);
      // Some releases placed no context, and kept no record of it.
      if (!digest && !placed && !copy.files.has(recordPath) && !copy.unreadable.has(recordPath))
        continue;
      const expect = (path: string, state: ReturnType<WorkspaceCopy['stateOf']>) =>
        expectWorkerFile(copy, turnId, path, state);
      const textOf = (path: string) => (copy.files.has(path) ? copy.readText(path) : null);
      const [record, index] = [textOf(recordPath), textOf(indexPath)];
      const context = record === null || index === null ? null : readKeptContext(record, index);
      if (context && digest && context.digest !== digest)
        throw new WorkspaceCopyFileError(
          `${recordPath} does not describe the package that the Worker of the Turn ${turnId} got.`
        );
      const remains = context
        ? { lost: [], files: context.files }
        : readContextRemains(record, index, { digest, placed: placed ?? new Set() });
      for (const { part, state } of remains.lost)
        expect({ record: recordPath, index: indexPath, package: directory }[part], state);
      for (const file of remains.files ?? []) {
        const path = `${directory}/${file.path}`;
        if (path !== indexPath) expect(path, copy.stateOf(path, file));
      }
      if (remains.files) indexed.add(turnId);
      // Only a record that agrees with its index says where the search is.
      if (!context?.trace) continue;
      const tracePath = retrievalTraceRelativePath(context.trace.reference);
      const { contentDigest } = context.trace;
      const state = copy.stateOf(tracePath, { contentDigest });
      if (state === 'whole') whole.add(tracePath);
      expect(tracePath, state);
    }

    const lost = new Set(copy.lostWorkerFiles.map(({ path }) => path));
    // When no index can say it, a file that Core could not read is one of a Worker by its place in
    // the Turn that this Worker did.
    for (const path of copy.unreadable) {
      const [, threadId, turnId, isPackage] = KEPT_FOR_TURN.exec(path) ?? [];
      if (!turnId || lost.has(path) || (isPackage && indexed.has(turnId))) continue;
      if (workerTurns.get(turnId) === threadId) expectWorkerFile(copy, turnId, path, 'missing');
    }
    // Each Turn names its traces, also a Turn of an agent inside Core.
    for (const row of copy.rows<Parameters<typeof decodeTurnRow>[1]>('control_turns')) {
      const { stored, turn } = decodeTurnRow(copy.owner, row);
      const place = { workspaceId: copy.workspaceId, threadId: turn.threadId, turnId: turn.id };
      if (losesKnowledge(stored))
        expectWorkerFile(
          copy,
          turn.id,
          dirname(retrievalTraceRelativePath(traceReference(place, 'list'))),
          'missing'
        );
      for (const { id, contentDigest } of stored.knowledgeTraces ?? []) {
        const path = retrievalTraceRelativePath(traceReference(place, id));
        if (lost.has(path) || copy.unreadable.has(path)) continue;
        const state = copy.stateOf(path, { contentDigest });
        expectWorkerFile(copy, turn.id, path, state);
        (state === 'whole' ? whole : lost).add(path);
      }
    }
    for (const path of copy.filesBelow('threads')) {
      if (!RETRIEVAL_TRACE.test(path) || lost.has(path)) continue;
      try {
        readRetainedV1(JSON.parse(copy.readText(path)), (trace) => trace);
      } catch (error) {
        const [, threadId, turnId] = KEPT_FOR_TURN.exec(path) ?? [];
        if (whole.has(path) || !turnId || workerTurns.get(turnId) !== threadId) throw error;
        expectWorkerFile(copy, turnId, path, 'damaged');
      }
    }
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
