import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1 } from '@openkit/protocol';
import { assertCanonicalDirectory, assertCanonicalRegularFile } from '@openkit/storage';
import { acquireDataRootLock, type DataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import {
  type DurableCommandRequestRead,
  inspectServerWorkReceipt,
  readCommandRequestRecordsFromSqlite,
  readDurableCommandRequestRecords,
} from '../storage/command-request-records.js';
import { clearWorkerCheckpointIfUnchanged } from '../storage/control-store-checkpoints.js';
import {
  bindServerWorkProductReadHandle,
  type ControlProductOwner,
  openControlStoreProductReadHandle,
} from '../storage/control-store-product-records.js';
import {
  type CoreDb,
  openBootVerifiedWorkspaceDb,
  openExistingCoreDbWithIntegrityCheck,
  serverStoragePath,
  type WorkspaceDb,
  withStoppedServerOwnerReadConnection,
} from '../storage/db.js';
import {
  readDataRootLayoutMarker,
  workspaceDbPath,
  workspaceGenerationPath,
} from '../storage/fs-layout.js';
import { loadServerThreadRecords } from '../storage/server-thread-records.js';
import { readStagedServerWork } from '../storage/server-work-intents.js';
import {
  assertSafeWorkspacePathSegment,
  listDirectoryNames,
  listNativeProducts,
  nativeProductScope,
  readNativeProduct,
  readNativeTurnEvents,
  readNativeTurnHistory,
  readPublishedAgentSessionIds,
  verifyTurnFileInputs,
} from '../storage/workspace-file-records.js';
import { listWorkspaceRecoveryPredecessors } from '../storage/workspace-recovery-journal.js';
import { listExportableAgentEnvironmentPackageSnapshots } from './aep-snapshot-ledger.js';
import {
  listSchedulerExecutionAttemptsForTurn,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempt-records.js';
import { getWorkerCheckpoint, type WorkerCheckpointRecord } from './worker-checkpoints.js';
import { isTerminalWorkerTurnStage } from './worker-stage.js';

/** Explicit checkpoint identity selected by the operator. */
export interface CancelledAdmissionCheckpointIdentity {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/** One selected checkpoint after dry-run classification or apply. */
export interface CancelledAdmissionCheckpointCleanupRow
  extends CancelledAdmissionCheckpointIdentity {
  readonly decision: 'absent' | 'removable' | 'removed' | 'refused';
  readonly reason: string;
  /** Exit for a checkpoint retained because an old published generation was reaped. */
  readonly nextAction?: 'workspace.archive then workspace.delete';
}

/** Result of one stopped-server checkpoint cleanup invocation. */
export interface CancelledAdmissionCheckpointCleanupResult {
  readonly applied: boolean;
  readonly backupRoot: string | null;
  readonly outcome: 'succeeded' | 'blocked';
  readonly removedCount: number;
  readonly rows: readonly CancelledAdmissionCheckpointCleanupRow[];
}

/** Input for the stopped-server missing-Turn checkpoint cleanup. */
export interface CleanCancelledAdmissionTaskCheckpointsInput {
  /** When true, delete proved checkpoints after a consistent backup. Dry-run is the default. */
  readonly apply?: boolean;
  /** External destination for Workspace database backups. Required even for dry-run. */
  readonly backupRoot: string;
  /** Explicit checkpoint identities. The command never scans for deletion candidates. */
  readonly checkpoints: readonly CancelledAdmissionCheckpointIdentity[];
  /** NanoCore data root whose server is stopped. */
  readonly dataRoot: string;
}

type ReadableReceipts = Extract<DurableCommandRequestRead, { status: 'readable' }>['records'];

type Classification = {
  readonly decision: 'absent' | 'removable' | 'refused';
  readonly reason: string;
};

const unprovedPredecessor = {
  decision: 'refused',
  reason: 'predecessor-history-unproved',
  nextAction: 'workspace.archive then workspace.delete',
} as const;

/**
 * Reports or deletes explicit failed Task checkpoints whose product Turns were never persisted.
 *
 * NanoCore must be stopped. Dry-run is the default. Apply backs up each mutated Workspace
 * database outside the data root, rechecks the selected row, and deletes only that checkpoint.
 */
export async function cleanCancelledAdmissionTaskCheckpoints(
  input: CleanCancelledAdmissionTaskCheckpointsInput
): Promise<CancelledAdmissionCheckpointCleanupResult> {
  const dataRoot = resolve(input.dataRoot);
  const backupRoot = resolve(input.backupRoot);
  const apply = input.apply === true;
  if (!existsSync(dataRoot)) {
    throw new Error(`Cancelled-admission checkpoint cleanup data root is missing: ${dataRoot}`);
  }
  if (backupRoot === dataRoot || backupRoot.startsWith(`${dataRoot}/`)) {
    throw new Error(
      'Cancelled-admission checkpoint cleanup backup root must be outside the data root.'
    );
  }
  if (input.checkpoints.length === 0) {
    throw new Error(
      'Cancelled-admission checkpoint cleanup requires at least one checkpoint identity.'
    );
  }
  const seen = new Set<string>();
  for (const identity of input.checkpoints) {
    const key = checkpointKey(identity);
    if (seen.has(key)) {
      throw new Error(
        `Cancelled-admission checkpoint cleanup received a duplicate identity: ${key}`
      );
    }
    seen.add(key);
  }

  let lock: DataRootLock;
  try {
    lock = acquireDataRootLock(dataRoot, {
      bootId: `cancelled-admission-checkpoint-cleanup-${randomUUID()}`,
    });
  } catch (error) {
    if (error instanceof DataRootLockError) {
      throw new Error(
        'Cancelled-admission checkpoint cleanup requires a stopped NanoCore with an exclusive data-root lock.'
      );
    }
    throw error;
  }

  let coreDb: CoreDb | null = null;
  const workspaceDbs = new Map<string, WorkspaceDb>();
  try {
    try {
      coreDb = openExistingCoreDbWithIntegrityCheck(dataRoot);
    } catch {
      return blocked(input.checkpoints, 'unreadable-history');
    }
    const openedCoreDb = coreDb;
    if (!openedCoreDb) {
      return blocked(input.checkpoints, 'unreadable-history');
    }
    const history = await readCleanupHistory(
      dataRoot,
      openedCoreDb,
      lock,
      input.checkpoints.map(({ turnId }) => turnId)
    );
    const receipts = readDurableCommandRequestRecords(dataRoot);
    if (history.status === 'unreadable' || receipts.status === 'unreadable') {
      return blocked(input.checkpoints, 'unreadable-history');
    }

    const classified = input.checkpoints.map((identity) => {
      const workspaceDb = openSelectedWorkspace(workspaceDbs, dataRoot, identity.workspaceId);
      const classification = classifyCheckpoint({
        checkpoint: identity,
        coreDb: openedCoreDb,
        dataRoot,
        history,
        receipts: receipts.records,
        workspaceDb,
      });
      return { ...identity, ...classification };
    });
    if (classified.some((row) => row.reason === 'unreadable-history')) {
      return blocked(input.checkpoints, 'unreadable-history');
    }
    if (classified.some((row) => row.reason === unprovedPredecessor.reason)) {
      return {
        applied: false,
        backupRoot: null,
        outcome: 'blocked',
        removedCount: 0,
        rows: classified,
      };
    }
    if (!apply) {
      return {
        applied: false,
        backupRoot: null,
        outcome: 'succeeded',
        removedCount: 0,
        rows: classified,
      };
    }

    const removable = classified.filter((row) => row.decision === 'removable');
    if (removable.length === 0) {
      return {
        applied: true,
        backupRoot: null,
        outcome: 'succeeded',
        removedCount: 0,
        rows: classified,
      };
    }

    const workspaceIds = [...new Set(removable.map((row) => row.workspaceId))];
    for (const workspaceId of workspaceIds) {
      const destination = join(backupRoot, 'workspaces', workspaceId, 'workspace.sqlite');
      if (existsSync(destination)) {
        throw new Error(
          'Cancelled-admission checkpoint cleanup backup destination already exists.'
        );
      }
      mkdirSync(dirname(destination), { recursive: true });
      const workspaceDb = openSelectedWorkspace(workspaceDbs, dataRoot, workspaceId);
      if (!workspaceDb) {
        throw new Error(
          'Cancelled-admission checkpoint cleanup lost the selected Workspace database.'
        );
      }
      await workspaceDb.sqlite.backup(destination);
    }

    const rows: CancelledAdmissionCheckpointCleanupRow[] = [];
    let removedCount = 0;
    for (const row of classified) {
      if (row.decision !== 'removable') {
        rows.push(row);
        continue;
      }
      const workspaceDb = openSelectedWorkspace(workspaceDbs, dataRoot, row.workspaceId);
      if (!workspaceDb) {
        rows.push({ ...row, decision: 'refused', reason: 'changed-before-delete' });
        continue;
      }
      const againHistory = await readCleanupHistory(dataRoot, openedCoreDb, lock, [row.turnId]);
      const againReceipts = readDurableCommandRequestRecords(dataRoot);
      if (againHistory.status === 'unreadable' || againReceipts.status === 'unreadable') {
        rows.push({ ...row, decision: 'refused', reason: 'changed-before-delete' });
        continue;
      }
      const again = classifyCheckpoint({
        checkpoint: row,
        coreDb: openedCoreDb,
        dataRoot,
        history: againHistory,
        receipts: againReceipts.records,
        workspaceDb,
      });
      if (again.reason === unprovedPredecessor.reason) {
        rows.push({ ...row, ...unprovedPredecessor });
        continue;
      }
      if (again.decision !== 'removable' || again.reason !== row.reason) {
        rows.push({ ...row, decision: 'refused', reason: 'changed-before-delete' });
        continue;
      }
      // The exclusive stopped phase retains the complete classifier and exact-row guard.
      const expected = getWorkerCheckpoint(workspaceDb, row.workspaceId, row.threadId, row.turnId);
      const cleared = expected && clearWorkerCheckpointIfUnchanged(workspaceDb, expected);
      if (!cleared) {
        rows.push({ ...row, decision: 'refused', reason: 'changed-before-delete' });
        continue;
      }
      removedCount += 1;
      rows.push({ ...row, decision: 'removed' });
    }
    return {
      applied: true,
      backupRoot,
      outcome: 'succeeded',
      removedCount,
      rows,
    };
  } finally {
    for (const workspaceDb of workspaceDbs.values()) {
      workspaceDb.sqlite.close();
    }
    coreDb?.sqlite.close();
    lock.release();
  }
}

/** Parses and runs the stopped-server checkpoint cleanup CLI. */
export function runCancelledAdmissionCheckpointCleanupCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => {
    process.stdout.write(line);
  }
): Promise<CancelledAdmissionCheckpointCleanupResult> {
  const args = parseArgs(argv);
  return cleanCancelledAdmissionTaskCheckpoints(args).then((result) => {
    write(
      `${JSON.stringify(
        {
          applied: result.applied,
          outcome: result.outcome,
          removedCount: result.removedCount,
          rows: result.rows,
        },
        null,
        2
      )}\n`
    );
    if (result.outcome === 'blocked') {
      throw new Error(
        'Cancelled-admission checkpoint cleanup blocked because history could not be proved.'
      );
    }
    return result;
  });
}

function parseArgs(argv: readonly string[]): CleanCancelledAdmissionTaskCheckpointsInput {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  let dataRoot: string | undefined;
  let backupRoot: string | undefined;
  let apply = false;
  const checkpoints: CancelledAdmissionCheckpointIdentity[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--dry-run') {
      continue;
    }
    if (flag === '--apply') {
      apply = true;
      continue;
    }
    const value = args[index + 1];
    if (flag === '--data-root') {
      if (!value) throw new Error('Missing value for --data-root');
      dataRoot = value;
      index += 1;
      continue;
    }
    if (flag === '--backup-root') {
      if (!value) throw new Error('Missing value for --backup-root');
      backupRoot = value;
      index += 1;
      continue;
    }
    if (flag === '--checkpoint') {
      if (!value) throw new Error('Missing value for --checkpoint');
      checkpoints.push(parseCheckpointIdentity(value));
      index += 1;
      continue;
    }
    throw new Error(`Unknown cancelled-admission checkpoint cleanup flag: ${flag ?? ''}`);
  }
  if (!dataRoot) {
    throw new Error('Missing required cancelled-admission checkpoint cleanup flag: --data-root');
  }
  if (!backupRoot) {
    throw new Error('Missing required cancelled-admission checkpoint cleanup flag: --backup-root');
  }
  return { apply, backupRoot, checkpoints, dataRoot };
}

function parseCheckpointIdentity(value: string): CancelledAdmissionCheckpointIdentity {
  const parts = value.split(':');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new Error(
      'Checkpoint identity must be workspaceId:threadId:turnId with no empty component.'
    );
  }
  return { workspaceId: parts[0]!, threadId: parts[1]!, turnId: parts[2]! };
}

function blocked(
  checkpoints: readonly CancelledAdmissionCheckpointIdentity[],
  reason: string
): CancelledAdmissionCheckpointCleanupResult {
  return {
    applied: false,
    backupRoot: null,
    outcome: 'blocked',
    removedCount: 0,
    rows: checkpoints.map((identity) => ({ ...identity, decision: 'refused', reason })),
  };
}

/** Owner-qualified selectors retain Server identity in the stopped deletion proof. */
interface CleanupTurnIdentity {
  readonly owner: ControlProductOwner;
  readonly threadId: string;
  readonly turnId: string;
}

type CleanupHistoryRead =
  | {
      readonly status: 'readable';
      readonly turns: readonly CleanupTurnIdentity[];
      readonly receipts: ReadableReceipts;
      readonly nativeEvidence: ReadonlySet<string>;
      readonly missingPredecessor: boolean;
    }
  | { readonly status: 'unreadable' };

/** Validates complete native work history before absence can authorize checkpoint deletion. */
async function readCleanupHistory(
  dataRoot: string,
  coreDb: CoreDb,
  lock: DataRootLock,
  selectedTurnIds: readonly string[]
): Promise<CleanupHistoryRead> {
  try {
    const turns: CleanupTurnIdentity[] = await withStoppedServerOwnerReadConnection(
      dataRoot,
      'server-work',
      lock,
      (sqlite) => {
        if (sqlite.prepare('PRAGMA foreign_key_check(control_product_entries)').get())
          throw new Error('Server-work product history has broken foreign keys.');
        const reader = bindServerWorkProductReadHandle(
          serverStoragePath(dataRoot, 'server-work'),
          sqlite
        );
        const published: CleanupTurnIdentity[] = loadServerThreadRecords(
          dataRoot,
          reader
        ).turns.map((turn) => ({ owner: turn.owner, threadId: turn.threadId, turnId: turn.id }));
        // Include the original Core decision before the Server owner publishes the product row.
        const local = sqlite.prepare(`SELECT request_id FROM server_work_intents
          WHERE json_extract(intent_json, '$.verb') = 'admit-turn'
            AND json_extract(intent_json, '$.target.turnId') = ?`);
        const decided = coreDb.sqlite.prepare(`SELECT request_id FROM idempotency_requests
          WHERE command_name = 'admit-turn' AND response_kind = 'storage-receipt'
            AND json_extract(response_json, '$.intent.target.turnId') = ?`);
        const { deploymentId } = readDataRootLayoutMarker(dataRoot);
        for (const turnId of new Set(selectedTurnIds)) {
          for (const requestId of new Set([
            ...(local.pluck().all(turnId) as string[]),
            ...(decided.pluck().all(turnId) as string[]),
          ])) {
            const original = readStagedServerWork(sqlite, requestId);
            if (
              original?.intent.verb !== 'admit-turn' ||
              original.intent.target.turnId !== turnId ||
              original.intent.deploymentId !== deploymentId
            )
              throw new Error('Server Turn admission lacks its original owner.');
            const decision = inspectServerWorkReceipt(coreDb, original.intent, true);
            if (
              decision.state !== 'settled' ||
              (original.receipt && !isDeepStrictEqual(original.receipt, decision.receipt))
            )
              throw new Error('Server Turn admission outcome is unproved.');
            if (decision.receipt.disposition === 'applied') {
              const { threadId } = original.intent.target;
              if (!published.some((turn) => turn.turnId === turnId && turn.threadId === threadId)) {
                published.push({ owner: { kind: 'server' }, threadId, turnId });
              }
            }
          }
        }
        return published;
      }
    );
    const nativeEvidence = await withStoppedServerOwnerReadConnection(
      dataRoot,
      'nanohost',
      lock,
      (sqlite) =>
        sqlite.transaction(() => {
          // The Native session carries the original route hashes and liveness.
          // A row for the exact attempt defeats absence even if the retained Turn link disagrees.
          const evidence = sqlite.prepare(`
            SELECT 1 FROM worker_backend_sessions
              WHERE turn_id = @turn OR (@lease IS NOT NULL AND attempt_id = @lease)
            UNION ALL SELECT 1 FROM worker_control_records
              WHERE turn_id = @turn OR (@session IS NOT NULL AND agent_session_id = @session)
            UNION ALL SELECT 1 FROM worker_control_rejected_evidence
              WHERE turn_id = @turn OR (@session IS NOT NULL AND agent_session_id = @session)
            UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints
              WHERE turn_id = @turn OR (@session IS NOT NULL AND agent_session_id = @session)
            UNION ALL SELECT 1 FROM agent_session_runtime_bindings
              WHERE current_turn_id = @turn
                 OR (@session IS NOT NULL AND agent_session_id = @session)
                 OR (@lease IS NOT NULL AND current_attempt_id = @lease)
            UNION ALL SELECT 1 FROM sandbox_runtime_records
              WHERE @binding IS NOT NULL AND sandbox_binding_ref = @binding
            LIMIT 1`);
          const hits = new Set<string>();
          for (const turn of new Set(selectedTurnIds)) {
            const leases = listLeasesForTurn(coreDb, turn);
            if (leases === 'unreadable')
              throw new Error('NanoHost checkpoint lineage is unreadable.');
            for (const lease of leases.length === 0 ? [undefined] : leases) {
              if (
                evidence.get({
                  turn,
                  binding: lease?.bindingRef ?? null,
                  lease: lease?.attemptId ?? null,
                  session: lease?.agentSessionId ?? null,
                })
              ) {
                hits.add(turn);
                break;
              }
            }
          }
          return hits;
        })()
    );
    const workspaceIds = listDirectoryNames(join(dataRoot, 'workspaces')).filter(
      (id) => id !== '.staging'
    );
    const retained = coreDb.sqlite
      .prepare(
        "SELECT workspace_id, active_db_generation FROM workspace_registry WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'"
      )
      .all() as { workspace_id: string; active_db_generation: number | null }[];
    if (retained.some((row) => !workspaceIds.includes(row.workspace_id)))
      return { status: 'unreadable' };
    const predecessors = listWorkspaceRecoveryPredecessors(coreDb);
    const receipts: ReadableReceipts[number][] = [];
    for (const predecessor of predecessors) {
      const read = readDurableCommandRequestRecords(predecessor.dataRoot);
      if (read.status === 'unreadable') return { status: 'unreadable' };
      receipts.push(...read.records);
    }
    let missingPredecessor = false;
    const sources = [
      ...workspaceIds.map((workspaceId) => ({ workspaceId, dataRoot })),
      ...predecessors,
    ].map(({ workspaceId, dataRoot: historyRoot }) => {
      assertSafeWorkspacePathSegment(workspaceId, 'Workspace id');
      return {
        workspaceId,
        scope: nativeProductScope(historyRoot, { kind: 'workspace', workspaceId }),
        isGenerationPredecessor: false,
      };
    });
    for (const { workspace_id: workspaceId, active_db_generation: current } of retained) {
      if (current === null || current === 1) continue;
      if (!Number.isSafeInteger(current) || current < 1) return { status: 'unreadable' };
      const root = join(dataRoot, 'workspaces', workspaceId);
      const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
      assertCanonicalDirectory(root);
      assertCanonicalDirectory(dirname(scope.path));
      let found = 0;
      for (const name of await readdir(dirname(scope.path))) {
        const generation = Number(/\.gen_([1-9][0-9]*)\.sqlite$/.exec(name)?.[1]);
        if (!Number.isSafeInteger(generation) || generation >= current) continue;
        const path = workspaceGenerationPath(root, workspaceId, generation);
        if (basename(path) !== name) continue;
        found++;
        sources.push({ workspaceId, scope: { ...scope, path }, isGenerationPredecessor: true });
      }
      if (found !== current - 1) missingPredecessor = true;
    }
    for (const { workspaceId, scope, isGenerationPredecessor } of sources) {
      assertCanonicalDirectory(dirname(dirname(scope.path)));
      assertCanonicalDirectory(dirname(scope.path));
      assertCanonicalRegularFile(scope.path);
      if (!readNativeProduct(scope, 'workspace', workspaceId)) return { status: 'unreadable' };
      const reader = openControlStoreProductReadHandle(scope.path, scope.owner);
      try {
        if (reader.sqlite.prepare('PRAGMA foreign_key_check(control_product_entries)').get())
          return { status: 'unreadable' };
        if (isGenerationPredecessor)
          receipts.push(...readCommandRequestRecordsFromSqlite(reader.sqlite));
      } finally {
        reader.close();
      }
      const threads = new Set(listNativeProducts(scope, 'thread').map((row) => row.record.id));
      for (const row of listNativeProducts(scope, 'turn')) {
        const turnId = row.record.id as string;
        const threadId = row.record.threadId as string;
        if (!threads.has(threadId)) return { status: 'unreadable' };
        const history = readNativeTurnHistory(scope, turnId);
        if (!history || history.turn.threadId !== threadId) return { status: 'unreadable' };
        verifyTurnFileInputs(dirname(dirname(scope.path)), history.turn);
        readNativeTurnEvents(scope, history.turn);
        turns.push({ owner: scope.owner, threadId, turnId });
      }
    }
    return { status: 'readable', turns, receipts, nativeEvidence, missingPredecessor };
  } catch {
    return { status: 'unreadable' };
  }
}

function openSelectedWorkspace(
  workspaceDbs: Map<string, WorkspaceDb>,
  dataRoot: string,
  workspaceId: string
): WorkspaceDb | null {
  const existing = workspaceDbs.get(workspaceId);
  if (existing) return existing;
  try {
    assertSafeWorkspacePathSegment(workspaceId, 'Workspace id');
    const root = join(dataRoot, 'workspaces', workspaceId);
    assertCanonicalDirectory(root);
    assertCanonicalDirectory(join(root, 'db'));
    assertCanonicalRegularFile(workspaceDbPath(dataRoot, workspaceId));
    const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
    if (!readNativeProduct(scope, 'workspace', workspaceId)) return null;
  } catch {
    return null;
  }
  const workspaceDb = openBootVerifiedWorkspaceDb(dataRoot, workspaceId);
  workspaceDbs.set(workspaceId, workspaceDb);
  return workspaceDb;
}

function classifyCheckpoint(input: {
  readonly checkpoint: CancelledAdmissionCheckpointIdentity;
  readonly coreDb: CoreDb;
  readonly dataRoot: string;
  readonly history: CleanupHistoryRead;
  readonly receipts: ReadableReceipts;
  readonly workspaceDb: WorkspaceDb | null;
}): Classification {
  if (input.history.status === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  const owner = readWorkspaceThreadOwner(input.dataRoot, input.checkpoint);
  if (owner !== 'ok') {
    return { decision: 'refused', reason: owner };
  }
  if (!input.workspaceDb) {
    return { decision: 'refused', reason: 'invalid-ownership' };
  }
  const checkpoint = getWorkerCheckpoint(
    input.workspaceDb,
    input.checkpoint.workspaceId,
    input.checkpoint.threadId,
    input.checkpoint.turnId
  );
  if (!checkpoint) {
    return { decision: 'absent', reason: 'absent' };
  }
  const shape = classifyShape(checkpoint);
  if (shape) return shape;
  const turn = classifyTurnAbsence(input.history.turns, input.checkpoint);
  if (turn) return turn;
  const leases = listLeasesForTurn(input.coreDb, checkpoint.turnId);
  if (leases === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  if (leases.some((lease) => lease.phase !== 'closed')) {
    return { decision: 'refused', reason: 'live-lease' };
  }
  if (leases.length > 1) {
    return { decision: 'refused', reason: 'multiple-leases' };
  }
  if (leases.some((lease) => !leaseMatches(lease, checkpoint))) {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  if (input.history.nativeEvidence.has(checkpoint.turnId))
    return { decision: 'refused', reason: 'runtime-evidence' };
  const evidence = classifyExecutionEvidence({
    checkpoint,
    dataRoot: input.dataRoot,
    lease: leases[0],
    receipts: [...input.receipts, ...input.history.receipts],
    workspaceDb: input.workspaceDb,
  });
  if (evidence) return evidence;
  const proof = classifyProof(input.coreDb, checkpoint, leases[0]);
  return proof.decision === 'removable' && input.history.missingPredecessor
    ? unprovedPredecessor
    : proof;
}

function classifyShape(checkpoint: WorkerCheckpointRecord): Classification | null {
  if (checkpoint.goalId !== null || checkpoint.taskId !== null) {
    return { decision: 'refused', reason: 'goal-ownership' };
  }
  if (!isTerminalWorkerTurnStage(checkpoint.stage)) {
    return { decision: 'refused', reason: 'nonterminal-checkpoint' };
  }
  if (checkpoint.stage !== 'failed' || checkpoint.stopReason !== 'error') {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  if (checkpoint.workerSessionId !== null) {
    return { decision: 'refused', reason: 'non-null-session' };
  }
  if (checkpoint.iteration !== 0) {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  const diagnostics = classifyDiagnostics(checkpoint.diagnosticsSummary);
  if (diagnostics === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  if (checkpoint.contextDigest !== null || diagnostics === 'evidence') {
    return { decision: 'refused', reason: 'runtime-evidence' };
  }
  return null;
}

function classifyTurnAbsence(
  turns: readonly CleanupTurnIdentity[],
  identity: CancelledAdmissionCheckpointIdentity
): Classification | null {
  const verdict = turnFileVerdict(
    turns.filter((hit) => hit.turnId === identity.turnId),
    identity
  );
  if (verdict === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  if (verdict === 'mismatched') {
    return { decision: 'refused', reason: 'mismatched-turn-lineage' };
  }
  if (verdict === 'present') {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  return null;
}

function turnFileVerdict(
  matches: readonly CleanupTurnIdentity[],
  identity: CancelledAdmissionCheckpointIdentity
): 'absent' | 'present' | 'mismatched' | 'unreadable' {
  if (matches.length === 0) return 'absent';
  if (matches.length !== 1) return 'unreadable';
  const hit = matches[0]!;
  return hit.owner.kind === 'workspace' &&
    hit.owner.workspaceId === identity.workspaceId &&
    hit.threadId === identity.threadId
    ? 'present'
    : 'mismatched';
}

function classifyExecutionEvidence(input: {
  readonly checkpoint: WorkerCheckpointRecord;
  readonly dataRoot: string;
  readonly lease: SchedulerExecutionAttemptRecord | undefined;
  readonly receipts: ReadableReceipts;
  readonly workspaceDb: WorkspaceDb;
}): Classification | null {
  const { checkpoint, dataRoot, lease, receipts, workspaceDb } = input;
  try {
    const runtime = workspaceDb.sqlite
      .prepare(
        `SELECT 1 AS found FROM runtime_evidence WHERE turn_id = ?
         UNION ALL SELECT 1 FROM evidence_bundles WHERE turn_id = ?
         LIMIT 1`
      )
      .get(checkpoint.turnId, checkpoint.turnId) as { found: number } | undefined;
    const snapshots = listExportableAgentEnvironmentPackageSnapshots(
      workspaceDb,
      checkpoint.workspaceId
    );
    const packageHit = snapshots.some(
      (snapshot) =>
        snapshot.turnId === checkpoint.turnId ||
        (lease !== undefined && snapshot.agentSessionId === lease.agentSessionId)
    );
    const sessions = readPublishedAgentSessionIds(dataRoot, checkpoint.workspaceId);
    if (sessions.status === 'unreadable') {
      return { decision: 'refused', reason: 'unreadable-history' };
    }
    const sessionHit =
      lease !== undefined &&
      lease.agentSessionId !== null &&
      sessions.sessionIds.includes(lease.agentSessionId);
    if (runtime || packageHit || sessionHit) {
      return { decision: 'refused', reason: 'runtime-evidence' };
    }
  } catch {
    return { decision: 'refused', reason: 'unreadable-history' };
  }

  const receiptHit = receipts.some((record) => {
    const responseId = 'id' in record.response ? record.response.id : null;
    return record.requestId === checkpoint.requestId || responseId === checkpoint.turnId;
  });
  if (receiptHit) {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  return null;
}

/** Requires a complete cancelled entry or an exact closed no-effect attempt; absence never substitutes for execution proof. */
function classifyProof(
  coreDb: CoreDb,
  checkpoint: WorkerCheckpointRecord,
  attempt: SchedulerExecutionAttemptRecord | undefined
): Classification {
  const admissions = listAdmissions(coreDb, checkpoint);
  if (admissions === 'unreadable') return { decision: 'refused', reason: 'unreadable-history' };
  const admission = admissions.length === 1 ? admissions[0] : undefined;
  if (
    !admission ||
    admission.requestId !== checkpoint.requestId ||
    admission.workspaceId !== checkpoint.workspaceId ||
    admission.threadId !== checkpoint.threadId ||
    admission.turnId !== checkpoint.turnId
  )
    return { decision: 'refused', reason: 'missing-provenance' };
  if (!attempt)
    return admission.status === 'cancelled'
      ? { decision: 'removable', reason: 'cancelled-admission' }
      : { decision: 'refused', reason: 'missing-provenance' };
  if (
    attempt.queueEntryId !== admission.queueEntryId ||
    attempt.phase !== 'closed' ||
    attempt.disposition !== 'not_accepted' ||
    attempt.operationId !== null ||
    attempt.terminalCause !== 'turn-start-failed'
  )
    return { decision: 'refused', reason: 'missing-provenance' };
  return { decision: 'removable', reason: 'turn-start-failed' };
}

function listLeasesForTurn(
  coreDb: CoreDb,
  turnId: string
): readonly SchedulerExecutionAttemptRecord[] | 'unreadable' {
  try {
    const rows = coreDb.sqlite
      .prepare(
        `SELECT DISTINCT workspace_id AS workspaceId, thread_id AS threadId
         FROM scheduler_execution_attempts WHERE turn_id = ?`
      )
      .all(turnId) as { readonly threadId: string; readonly workspaceId: string }[];
    const leases: SchedulerExecutionAttemptRecord[] = [];
    for (const row of rows) {
      leases.push(
        ...listSchedulerExecutionAttemptsForTurn(coreDb, {
          threadId: row.threadId,
          turnId,
          workspaceId: row.workspaceId,
        })
      );
    }
    return leases;
  } catch {
    return 'unreadable';
  }
}

function leaseMatches(
  lease: SchedulerExecutionAttemptRecord,
  checkpoint: WorkerCheckpointRecord
): boolean {
  return (
    lease.workspaceId === checkpoint.workspaceId &&
    lease.threadId === checkpoint.threadId &&
    lease.turnId === checkpoint.turnId
  );
}

function listAdmissions(
  coreDb: CoreDb,
  checkpoint: WorkerCheckpointRecord
):
  | readonly {
      readonly queueEntryId: string;
      readonly requestId: string | null;
      readonly status: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly workspaceId: string;
    }[]
  | 'unreadable' {
  try {
    return coreDb.sqlite
      .prepare(
        `SELECT schema_version AS schemaVersion, queue_entry_id AS queueEntryId, request_id AS requestId, status,
                workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId
         FROM scheduler_admission_entries
         WHERE turn_id = ? OR request_id = ?
         ORDER BY queue_entry_id ASC`
      )
      .all(checkpoint.turnId, checkpoint.requestId)
      .map((row) => readRetainedV1(row, () => row)) as {
      readonly queueEntryId: string;
      readonly requestId: string | null;
      readonly status: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly workspaceId: string;
    }[];
  } catch {
    return 'unreadable';
  }
}

/** Resolves exact selected ownership through the existing read-only native metadata owner. */
function readWorkspaceThreadOwner(
  dataRoot: string,
  identity: CancelledAdmissionCheckpointIdentity
): 'ok' | 'invalid-ownership' | 'unreadable-history' {
  try {
    assertSafeWorkspacePathSegment(identity.workspaceId, 'Workspace id');
    assertSafeWorkspacePathSegment(identity.threadId, 'Thread id');
    const scope = nativeProductScope(dataRoot, {
      kind: 'workspace',
      workspaceId: identity.workspaceId,
    });
    if (!existsSync(scope.path)) return 'invalid-ownership';
    return readNativeProduct(scope, 'workspace', identity.workspaceId) &&
      readNativeProduct(scope, 'thread', identity.threadId)
      ? 'ok'
      : 'invalid-ownership';
  } catch {
    return 'unreadable-history';
  }
}

function classifyDiagnostics(
  diagnosticsSummary: string | null
): 'none' | 'evidence' | 'unreadable' {
  if (diagnosticsSummary === null || diagnosticsSummary.trim() === '') return 'none';
  const looksStructured =
    diagnosticsSummary.trim().startsWith('{') || diagnosticsSummary.trim().startsWith('[');
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticsSummary);
  } catch {
    return looksStructured ? 'unreadable' : 'none';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 'unreadable';
  }
  const record = parsed as Record<string, unknown>;
  if ('itemIds' in record && !Array.isArray(record.itemIds)) return 'unreadable';
  if ('artifactIds' in record && !Array.isArray(record.artifactIds)) return 'unreadable';
  if ('contextAssembly' in record) return 'evidence';
  const itemIds = record.itemIds;
  const artifactIds = record.artifactIds;
  if (
    (Array.isArray(itemIds) && itemIds.length > 0) ||
    (Array.isArray(artifactIds) && artifactIds.length > 0)
  ) {
    return 'evidence';
  }
  return 'none';
}

function checkpointKey(identity: CancelledAdmissionCheckpointIdentity): string {
  return `${identity.workspaceId}:${identity.threadId}:${identity.turnId}`;
}
