import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WORKSPACE_RESOURCE_POLICY_FEATURE } from '@openkit/config-schema';
import {
  allocateEntityId,
  deriveEntityId,
  PROTOCOL_VERSION,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  copyVerifiedFile,
  ensureCanonicalDirectory,
  publishCanonicalPathAsync,
  publishDurableFile,
} from '@openkit/storage';
import { sql } from 'drizzle-orm';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import type { DataRootLock } from '../bootstrap/lock.js';
import { recoverRunningCapabilityCalls } from '../capability/usage-ledger.js';
import {
  publishWorkspaceResourceCatalog,
  readWorkspaceResourceCatalog,
  resourceCatalogDocumentPath,
} from '../catalog/resource-catalog.js';
import { parseJsoncObject } from '../config/jsonc.js';
import {
  prepareNativeExecutionEvidence,
  provesCancelledTaskBeforeAdmission,
} from '../runtime/execution-attempt-checkpoint-proof.js';
import type { ReadCheckpointNativeEvidence } from '../runtime/execution-attempts.js';
import {
  type ControlGoalCommandInput,
  ControlGoalCommandInputSchema,
} from '../runtime/goal-codecs.js';
import { readUnsettledWorkspaceGoals } from '../runtime/goal-native.js';
import {
  applyPendingCloseout,
  type ControlPendingCommandInput,
  isReadyOutcome,
  listThreadPendingRequests,
  type PreparedControlPendingCommand,
  readPendingRequest,
  renderPendingOutcomeItems,
} from '../runtime/pending-requests.js';
import { readWorkerTerminalFacts } from '../runtime/runtime-evidence.js';
import {
  hasTerminalTaskWorkerOutcome,
  listExportableWorkerCheckpoints,
} from '../runtime/worker-checkpoints.js';
import { listWorkspaceQuarantineRecords } from '../runtime/workspace-quarantine-records.js';
import {
  commandRequestExpiresAt,
  commandRequestKey,
  readCommandRequestRecordsFromSqlite,
} from './command-request-records.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import { commandInputHash } from './control-store-input.js';
import type {
  applyControlPendingTransition,
  ControlPendingTransition,
  prepareControlPendingCommands,
} from './control-store-pending.js';
import {
  type ControlProductEntry,
  openControlStoreProductReadHandle,
  readProduct,
} from './control-store-product-records.js';
import type {
  applyControlTerminal,
  ControlContentPreparation,
  ControlTerminalTransition,
  PreparedControlTerminal,
  prepareControlTerminal,
  remapControlThreadOwners,
} from './control-store-products.js';
import {
  bindWorkspaceSqlite,
  type CoreDb,
  type WorkspaceDb,
  withStoppedServerOwnerReadConnection,
} from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { prepareRetainedProductJson } from './immutable-content.js';
import {
  exportRecurringPortableHistory,
  pauseRestoredSchedules,
  RECURRING_PORTABLE_PATHS,
  readRecurringPortableFiles,
} from './recurring-portable-history.js';
import { makeVaultHistoryInert } from './vault-portable.js';
import {
  endCaptureInDb,
  inspectCapture,
  protectCaptureInDb,
} from './workspace-capture-protection.js';
import {
  loadWorkspace,
  nativeProductScope,
  readNativeTurnEvents,
  readNativeTurnHistory,
  readWorkspaceMoveRecord,
  recoverArtifactVersions,
  writeWorkspaceMoveMarkerRevision,
} from './workspace-file-records.js';

export type { ReadCheckpointNativeEvidence } from '../runtime/execution-attempts.js';

/** Supplies Scheduler and Volume evidence from the locked original NanoHost owner. */
export function withStoppedWorkspaceTaskEvidence<Value>(
  dataRoot: string,
  lock: DataRootLock,
  read: (readNativeEvidence: ReturnType<typeof prepareNativeExecutionEvidence>) => Value
): Promise<Awaited<Value>> {
  return withStoppedServerOwnerReadConnection(dataRoot, 'nanohost', lock, (sqlite) =>
    read(prepareNativeExecutionEvidence(sqlite))
  );
}

/** Lists unsettled Tasks and their Goal owners in the supplied Workspace cut. */
export function readWorkspaceTaskCensus(
  db: WorkspaceDb,
  coreDb?: CoreDb,
  readNativeEvidence?: ReadCheckpointNativeEvidence
): string[] {
  const { sqlite, workspaceId } = db;
  const scope = {
    ...nativeProductScope(db.dataRoot, { kind: 'workspace', workspaceId }),
    path: sqlite.name,
    sqlite,
  };
  const tasks = new Set(
    sqlite
      .prepare(`
        SELECT thread_id FROM audit_events WHERE workspace_id = ? AND thread_id IS NOT NULL
          AND category = 'command'
          AND action = 'task.start' AND outcome = 'succeeded' AND resource = 'turn:' || turn_id
      `)
      .pluck()
      .all(workspaceId) as string[]
  );
  // The original worker input survives ordinary command receipt and checkpoint collection.
  const hasTaskInput = sqlite.prepare(`
    SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? AND is_current = 1
      AND turn_id = ? AND json_extract(identity_json, '$.type') = 'user-message'
  `);
  const turns = sqlite.prepare('SELECT id, thread_id FROM control_turns').all() as {
    id: string;
    thread_id: string;
  }[];
  const turnOwners = new Map(turns.map(({ id, thread_id }) => [id, thread_id]));
  const unresolved = new Set<string>();
  for (const goal of readUnsettledWorkspaceGoals(sqlite, workspaceId))
    unresolved.add(`goal:${goal.goalId}`);
  for (const checkpoint of listExportableWorkerCheckpoints(db, workspaceId)) {
    const threadId = turnOwners.get(checkpoint.turnId);
    if (threadId === checkpoint.threadId) tasks.add(threadId);
    else if (
      threadId !== undefined ||
      coreDb === undefined ||
      !provesCancelledTaskBeforeAdmission(
        coreDb,
        db,
        checkpoint,
        () => readCommandRequestRecordsFromSqlite(sqlite),
        readNativeEvidence
      )
    )
      unresolved.add(`task:${checkpoint.threadId}`);
  }
  for (const { id, thread_id } of turns) {
    if (!tasks.has(thread_id) && hasTaskInput.get(deriveEntityId('it', ['task-user', id]), id))
      tasks.add(thread_id);
  }

  const threadHead = sqlite.prepare(`
    SELECT id, admission_order FROM control_turns WHERE thread_id = ?
    ORDER BY admission_order DESC LIMIT 2
  `);
  for (const threadId of tasks) {
    const [latest, previous] = threadHead.all(threadId) as {
      id: string;
      admission_order: number;
    }[];
    const id = latest?.id;
    const history =
      id && latest.admission_order !== previous?.admission_order
        ? readNativeTurnHistory(scope, id)
        : undefined;
    if (history) {
      const { turn } = history;
      const outcomes = readNativeTurnEvents(scope, turn).flatMap((event) =>
        event.event === 'turn.completed' && event.data.type === 'turn-completed'
          ? [event.data.stopReason]
          : []
      );
      const [reason] = outcomes;
      // Resolving a human Gate can end the worker Turn while the Task awaits its next step.
      const hasGateResponse = turn.items.some(
        (item) =>
          item.type === 'user-input-response' ||
          (item.type === 'approval-decision' &&
            !(item.actor.kind === 'system' && item.actor.id === 'nanocore-repo-push-policy'))
      );
      if (
        outcomes.length === 1 &&
        reason &&
        hasTerminalTaskWorkerOutcome(db, turn, reason) &&
        !listThreadPendingRequests(sqlite, workspaceId, threadId).some(isReadyOutcome) &&
        (!hasGateResponse || reason === 'aborted')
      )
        continue;
    }
    unresolved.add(`task:${id ?? threadId}`);
  }
  return [...unresolved].sort();
}

/** One selected capture decision; closure verification and writer exclusion stay with its lifecycle. */
export interface ControlRecoveryCaptureInput {
  readonly workspaceId: string;
  readonly captureId: string;
  readonly state: 'finished' | 'abandoned';
}

/** The live capture request's original pin, before its private cut is copied. */
export interface ControlRecoveryCapturePinInput {
  readonly workspaceId: string;
  readonly captureId: string;
  readonly origin: 'manual' | 'automatic';
}

/** Pins the original capture inside the native covering transaction. */
export function applyControlRecoveryCapturePin(
  db: WorkspaceDb,
  input: ControlRecoveryCapturePinInput
): void {
  if (db.workspaceId !== input.workspaceId) throw new ControlProductPreconditionError();
  protectCaptureInDb(db, input.workspaceId, input.captureId, { origin: input.origin });
}

/** Uses the original first-terminal owner inside the native covering transaction. */
export function applyControlRecoveryCapture(
  db: WorkspaceDb,
  input: ControlRecoveryCaptureInput
): void {
  if (db.workspaceId !== input.workspaceId) throw new ControlProductPreconditionError();
  endCaptureInDb(db, input.workspaceId, input.captureId, input.state);
}

/** Original source seal tuple; marker publication and capture completion remain later fenced steps. */
export interface ControlRecoveryMoveOutInput {
  readonly workspaceId: string;
  readonly captureId: string;
  readonly expectedRevision: number;
  readonly manifestDigest: string;
}

/** Commits current source lifecycle and its original Audit together, preserving active publication rights. */
export function applyControlRecoveryMoveOut(
  db: WorkspaceDb,
  input: ControlRecoveryMoveOutInput
): void {
  if (
    db.workspaceId !== input.workspaceId ||
    !db.sqlite.inTransaction ||
    inspectCapture(db, input.workspaceId, input.captureId)?.state !== 'active'
  )
    throw new ControlProductPreconditionError();
  const workspace = readProduct(
    db.sqlite,
    { kind: 'workspace', workspaceId: input.workspaceId },
    'workspace',
    input.workspaceId
  );
  if (!workspace) throw new ControlProductPreconditionError();
  const current = readWorkspaceMoveRecord(db.sqlite, input.workspaceId);
  if (!current) throw new ControlProductPreconditionError();
  if (
    current.revision === input.expectedRevision + 1 &&
    current.movedOut?.backupId === input.captureId &&
    current.movedOut.manifestDigest === input.manifestDigest
  )
    return;
  if (current.revision !== input.expectedRevision || current.movedOut !== undefined)
    throw new ControlProductPreconditionError();
  writeWorkspaceMoveMarkerRevision(db.sqlite, input.workspaceId, input.expectedRevision, {
    backupId: input.captureId,
    manifestDigest: input.manifestDigest,
  });
  recordWorkspaceAuditEvent({
    workspaceDb: db,
    workspaceId: input.workspaceId,
    action: 'workspace.move-out',
    resource: `workspace:${input.workspaceId}`,
    outcome: 'succeeded',
    summary: `Moved out ${input.captureId} ${input.manifestDigest}.`,
  });
}

/** Cleanup facts for an already admitted, unpublished restore or MOVE candidate. */
export interface ControlRecoveryCleanupInput {
  readonly workspaceId: string;
  readonly action: 'workspace.restore' | 'workspace.move-in';
  readonly summary: string;
  readonly preparation: {
    readonly now: string;
    readonly requiredFeatures: readonly string[];
    readonly restricted: boolean;
    readonly ownerId: string;
    readonly memberMappings: readonly {
      readonly sourceAccountId: string;
      readonly targetAccountId: string;
    }[];
  };
}

/** Prepares inert history and target policy before cleanup SQL on the admitted private candidate. */
export async function prepareControlRecoveryCleanup(
  db: WorkspaceDb,
  input: ControlRecoveryCleanupInput,
  root: string
): Promise<void> {
  if (db.workspaceId !== input.workspaceId || db.sqlite.inTransaction)
    throw new ControlProductPreconditionError();
  // Keep the complete original file/history census inside the admitted native owner.
  await recoverArtifactVersions(db.dataRoot, {
    workspaceId: db.workspaceId,
    workspaceRoot: root,
    databasePath: db.sqlite.name,
  });
  loadWorkspace(root, db.workspaceId, db.sqlite.name);
  const owner = { kind: 'workspace' as const, workspaceId: db.workspaceId };
  const threads = (
    db.sqlite.prepare('SELECT id FROM control_threads').pluck().all() as string[]
  ).map((id) => {
    const record = readProduct(db.sqlite, owner, 'thread', id)?.record;
    if (!record || typeof record.id !== 'string') throw new ControlProductPreconditionError();
    return {
      id: record.id,
      visibility: record.visibility,
      privateOwnerUserId: record.privateOwnerUserId,
    };
  });
  if (input.preparation.requiredFeatures.includes('workspace.recurring-triggers.v1')) {
    const turns = new Map(
      (db.sqlite.prepare('SELECT id FROM control_turns').pluck().all() as string[]).map((id) => {
        const record = readProduct(db.sqlite, owner, 'turn', id)?.record;
        if (!record || typeof record.threadId !== 'string')
          throw new ControlProductPreconditionError();
        return [id, record.threadId] as const;
      })
    );
    const history = readRecurringPortableFiles(
      new Map(
        Object.values(RECURRING_PORTABLE_PATHS).map((path) => [
          path,
          readFileSync(join(root, path), 'utf8'),
        ])
      ),
      {
        workspaceId: db.workspaceId,
        threadIds: new Set(threads.map((thread) => thread.id)),
        turns,
      }
    );
    if (!isDeepStrictEqual(history, exportRecurringPortableHistory(db.sqlite, db.workspaceId)))
      throw new ControlProductPreconditionError();
  }
  if (input.action !== 'workspace.move-in' && !input.preparation.restricted) return;
  const configPath = join(root, 'config/workspace.jsonc');
  const config = parseJsoncObject(readFileSync(configPath, 'utf8')) as {
    workspace: { policy?: { mediation?: unknown } };
    requiredFeatures?: string[];
  };
  config.requiredFeatures = [
    ...new Set([...(config.requiredFeatures ?? []), WORKSPACE_RESOURCE_POLICY_FEATURE]),
  ];
  const pairs = new Map(
    input.preparation.memberMappings.map((pair) => [pair.sourceAccountId, pair.targetAccountId])
  );
  const unavailable =
    input.action === 'workspace.move-in'
      ? threads.filter(
          (thread) =>
            thread.visibility === 'private' && !pairs.has(thread.privateOwnerUserId as string)
        )
      : threads;
  const anchor = { owner, kind: 'workspace', id: db.workspaceId };
  config.workspace.policy = {
    mediation: {
      schemaVersion: 1,
      statements: unavailable.map((thread) => ({
        id: `recovery-${thread.id}`,
        kind: 'managed-boundary',
        state: 'active',
        author: { kind: 'human', id: input.preparation.ownerId },
        authority: { kind: 'human', userId: input.preparation.ownerId },
        authoredAt: input.preparation.now,
        lifetime: { anchor },
        scope: {
          subjects: [],
          actions: [],
          resources: [
            { kind: 'container', container: { ...anchor, kind: 'thread', id: thread.id } },
          ],
        },
      })),
    },
  };
  const staged = join(root, 'config', `.recovery-${randomUUID()}.tmp`);
  await publishDurableFile({ destinationPath: staged, bytes: JSON.stringify(config), mode: 0o600 });
  await publishCanonicalPathAsync(staged, configPath);
  const catalog = readWorkspaceResourceCatalog(db.dataRoot, db.workspaceId);
  // Keep the single revision-protected catalog mutation owner, including retained annotations.
  publishWorkspaceResourceCatalog({
    dataRoot: db.dataRoot,
    workspaceId: db.workspaceId,
    expectedRevision: catalog.revision,
    catalog: {
      ...catalog,
      mcp: {
        ...catalog.mcp,
        bindings: catalog.mcp.bindings.map((binding) => ({
          ...binding,
          enabled: false,
          credentialBindings: [],
        })),
      },
      plugins: { ...catalog.plugins, installations: [] },
      skills: { ...catalog.skills, pins: [] },
    },
  });
}

/** Applies existing recovery owners together; only the native covering commit acknowledges them. */
export function applyControlRecoveryCleanup(
  db: WorkspaceDb,
  input: ControlRecoveryCleanupInput,
  remapThreadOwners: typeof remapControlThreadOwners
): void {
  if (db.scope !== 'workspace' || db.workspaceId !== input.workspaceId || !db.sqlite.inTransaction)
    throw new ControlProductPreconditionError();
  if (input.action === 'workspace.move-in') {
    // Resolve every target from the original rows: injective account maps can still overlap source ids.
    const pairs = new Map(
      input.preparation.memberMappings.map((pair) => [pair.sourceAccountId, pair.targetAccountId])
    );
    remapThreadOwners(db, pairs);
  }
  pauseRestoredSchedules(db);
  makeVaultHistoryInert(db.sqlite);
  recoverRunningCapabilityCalls({ workspaceDb: db });
  const captures = db.sqlite
    .prepare("SELECT capture_id FROM workspace_capture_records WHERE state='active'")
    .pluck()
    .all() as string[];
  for (const capture of captures) endCaptureInDb(db, db.workspaceId, capture, 'finished');
  recordWorkspaceAuditEvent({
    workspaceDb: db,
    workspaceId: db.workspaceId,
    action: input.action,
    resource: `workspace:${db.workspaceId}`,
    outcome: 'succeeded',
    summary: input.summary,
  });
}

/** Root-locked current safety source for an already admitted private restore candidate. */
export interface ControlRecoverySafetyInput {
  readonly workspaceId: string;
  readonly sourceDataRoot: string;
  /** W1 keeps the current Workspace files and selects only a different DB generation. */
  readonly reuseWorkspaceFiles?: true;
}

/** Existing refusal distinctions; no source row crosses the message boundary. */
export type ControlRecoverySafetyResult = 'preserved' | 'unavailable' | 'moved-out';

/** Worker-local source census, held only until the owning candidate transition settles. */
export type PreparedControlRecoverySafety =
  | {
      readonly result: 'preserved';
      readonly rows: readonly Record<string, unknown>[];
      readonly quarantineHolds: readonly Record<string, unknown>[];
    }
  | { readonly result: 'unavailable' | 'moved-out' };

/** Reads current safety without migrations or writes, and closes the source before byte preparation. */
function readControlRecoverySafety(
  input: ControlRecoverySafetyInput
): PreparedControlRecoverySafety {
  let current: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
  try {
    current = openControlStoreProductReadHandle(
      workspaceDbPath(input.sourceDataRoot, input.workspaceId),
      { kind: 'workspace', workspaceId: input.workspaceId }
    );
    if (current.sqlite.pragma('integrity_check', { simple: true }) !== 'ok')
      return { result: 'unavailable' };
    if (
      current.sqlite
        .prepare("SELECT json_extract(record_json,'$.movedOut') FROM control_workspaces WHERE id=?")
        .pluck()
        .get(input.workspaceId)
    )
      return { result: 'moved-out' };
    const quarantineHolds = [];
    if (input.reuseWorkspaceFiles) {
      const db = bindWorkspaceSqlite(current.sqlite, input.sourceDataRoot, input.workspaceId);
      const readRow = current.sqlite.prepare(
        'SELECT * FROM workspace_quarantine_records WHERE workspace_id = ? AND quarantine_record_id = ?'
      );
      for (const record of listWorkspaceQuarantineRecords(db, input.workspaceId)) {
        if (record.retentionClass !== 'legal-hold') continue;
        const row = readRow.get(input.workspaceId, record.id) as
          | Record<string, unknown>
          | undefined;
        if (!row || record.workspaceId !== input.workspaceId) return { result: 'unavailable' };
        quarantineHolds.push(row);
      }
    }
    return {
      result: 'preserved',
      rows: current.sqlite.prepare('SELECT * FROM evidence_bundles').all() as Record<
        string,
        unknown
      >[],
      quarantineHolds,
    };
  } catch {
    // Only an unreadable source may use the original explicit lost-safety acknowledgement.
    return { result: 'unavailable' };
  } finally {
    current?.close();
  }
}

/** Prepares current private bytes before candidate SQL; a late copy failure is never unavailable safety. */
export async function prepareControlRecoverySafety(
  input: ControlRecoverySafetyInput,
  candidateRoot: string
): Promise<PreparedControlRecoverySafety> {
  const safety = readControlRecoverySafety(input);
  if (safety.result !== 'preserved') return safety;
  // The admitted private candidate is never published if any copy, validation or sync fails.
  const config = join(candidateRoot, 'config/workspace.jsonc');
  const stagedConfig = join(candidateRoot, 'config', `.recovery-${randomUUID()}.tmp`);
  await copyVerifiedFile({
    sourcePath: join(
      input.sourceDataRoot,
      'workspaces',
      input.workspaceId,
      'config/workspace.jsonc'
    ),
    destinationPath: stagedConfig,
    mode: 0o600,
  });
  await publishCanonicalPathAsync(stagedConfig, config);
  const catalogRoot = join(candidateRoot, 'catalog');
  ensureCanonicalDirectory(catalogRoot);
  const stagedCatalog = join(catalogRoot, `.recovery-${randomUUID()}.tmp`);
  const sourceCatalog = resourceCatalogDocumentPath(input.sourceDataRoot, {
    kind: 'workspace',
    workspaceId: input.workspaceId,
  });
  const retainedCatalog = await lstat(sourceCatalog).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  // The current catalog is authored authority. Preserve its bytes and revision across W1.
  if (retainedCatalog) {
    await copyVerifiedFile({ sourcePath: sourceCatalog, destinationPath: stagedCatalog });
  } else {
    await publishDurableFile({
      destinationPath: stagedCatalog,
      bytes: JSON.stringify(readWorkspaceResourceCatalog(input.sourceDataRoot, input.workspaceId)),
    });
  }
  await publishCanonicalPathAsync(stagedCatalog, join(catalogRoot, 'catalog.json'));
  readWorkspaceResourceCatalog(dirname(dirname(candidateRoot)), input.workspaceId);
  return safety;
}

/** Replaces captured safety with the proved current rows; failures never become lost-safety consent. */
export function applyControlRecoverySafety(
  db: WorkspaceDb,
  input: ControlRecoverySafetyInput,
  prepared: PreparedControlRecoverySafety
): ControlRecoverySafetyResult {
  if (db.workspaceId !== input.workspaceId || !db.sqlite.inTransaction)
    throw new ControlProductPreconditionError();
  if (prepared.result !== 'preserved') return prepared.result;
  db.sqlite.prepare('DELETE FROM evidence_bundles').run();
  for (const [target, rows] of [
    ['INSERT INTO evidence_bundles', prepared.rows],
    ['INSERT OR REPLACE INTO workspace_quarantine_records', prepared.quarantineHolds],
  ] as const) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.sqlite
        .prepare(
          `${target} (${columns.map((key) => `"${key}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`
        )
        .run(...Object.values(row));
    }
  }
  return 'preserved';
}

/** Prepares the existing native Goal command for an archive or private recovery generation. */
export function prepareWorkspaceGoalStops(
  db: WorkspaceDb,
  authorize: () => Pick<ControlGoalCommandInput, 'context' | 'administrator' | 'resourcePolicy'>
) {
  const goals = [];
  for (const { state, ...goal } of readUnsettledWorkspaceGoals(db.sqlite, db.workspaceId)) {
    if (state !== 'Stopping') goals.push(goal);
  }
  if (!goals.length) return [];
  const authority = authorize();
  const { actor } = authority.context;
  const { workspaceId } = db;
  const operation = 'goal.cancel';
  return goals.map((goal) => {
    const requestId = randomUUID();
    const createdAt = new Date().toISOString();
    const args = {
      ...goal,
      workspaceId,
      requestId,
      reason: 'Workspace lifecycle requires Goal cancellation.',
    };
    const scope = { workspaceId, threadId: goal.threadId, actorId: actor.userId };
    return ControlGoalCommandInputSchema.parse({
      command: { operation, arguments: args },
      ...authority,
      receipt: {
        key: commandRequestKey(operation, requestId, scope),
        command: operation,
        requestId,
        scope,
        inputHash: commandInputHash(args),
        responseKind: 'goal',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
      grantAdmission: null,
      externalEvidence: [],
      proposalTurnId: null,
      pendingItem: null,
    });
  });
}

/** Prepares existing Pending commands from the frozen Workspace census. */
export function prepareWorkspacePendingStops(
  db: WorkspaceDb,
  actor: ControlGoalCommandInput['context']['actor'],
  pendingIds: readonly string[]
): ControlPendingTransition[] {
  return pendingIds.map((id) => {
    const request = readPendingRequest(db.sqlite, id);
    if (!request || request.workspaceId !== db.workspaceId)
      throw new ControlProductPreconditionError();
    const binding = {
      workspaceId: db.workspaceId,
      threadId: request.threadId,
      requestId: request.requestId,
      now: new Date().toISOString(),
      actor: { kind: 'user' as const, id: actor.userId },
      expected: [{ requestId: request.requestId, sourceHash: commandInputHash(request) }],
    };
    return {
      input:
        request.kind === 'approval'
          ? { action: 'deny', ...binding, decisionContext: actor }
          : { action: 'invalidate', ...binding, event: 'workspace.archive' },
      entries: [],
      products: [],
      receipt: null,
    };
  });
}

/** One existing durable history unit; no phase or cursor survives acknowledgement. */
export type PreparedControlRecoveryHistory =
  | { readonly kind: 'done' }
  | {
      readonly kind: 'terminal';
      readonly input: ControlTerminalTransition;
      readonly prepared: PreparedControlTerminal;
    }
  | {
      readonly kind: 'pending';
      readonly input: ControlPendingTransition;
      readonly prepared: PreparedControlPendingCommand;
    };

/** Worker-injected history preparation hooks; keeps Main free of worker-only History writers. */
export interface ControlRecoveryHistoryPreparation {
  readonly prepareControlTerminal: typeof prepareControlTerminal;
  readonly prepareControlPendingCommands: typeof prepareControlPendingCommands;
}

/** Worker-injected history apply hooks; keeps Main free of worker-only History writers. */
export interface ControlRecoveryHistoryApplier {
  readonly applyControlTerminal: typeof applyControlTerminal;
  readonly applyControlPendingTransition: typeof applyControlPendingTransition;
}

/** Prepares one captured history transition without calling a worker client or holding SQL across byte awaits. */
export async function prepareControlRecoveryHistory(
  db: WorkspaceDb,
  workspaceId: string,
  root: string,
  directories: ControlContentPreparation,
  writers: ControlRecoveryHistoryPreparation
): Promise<PreparedControlRecoveryHistory> {
  if (db.workspaceId !== workspaceId || db.sqlite.inTransaction)
    throw new ControlProductPreconditionError();
  const scope = {
    ...nativeProductScope(db.dataRoot, { kind: 'workspace', workspaceId }, root),
    path: db.sqlite.name,
  };
  const { owner, contentMount: mount } = scope;
  const now = new Date().toISOString();
  const openTurn = db.db.get<{ id: string }>(
    sql`SELECT id FROM control_turns WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling') ORDER BY id LIMIT 1`
  );
  if (openTurn) {
    const history = readNativeTurnHistory(scope, openTurn.id);
    if (!history) throw new ControlProductPreconditionError();
    const turn = {
      ...history.turn,
      status: 'interrupted' as const,
      completedAt: now,
      error: {
        code: 'workspace_recovered',
        message: 'Captured work was interrupted by offline recovery.',
      },
    };
    const sequence = Number(
      db.sqlite
        .prepare(
          "SELECT COALESCE(MAX(sequence),0)+1 FROM control_product_entries WHERE kind='event' AND turn_id=?"
        )
        .pluck()
        .get(turn.id)
    );
    const governed = readWorkerTerminalFacts(db, turn.id, 'interrupted')?.publication;
    const input: ControlTerminalTransition = {
      owner,
      turn: {
        kind: 'turn',
        expectedRevision: history.revision,
        record: writeRetainedV1({
          ...turn,
          items: [],
          captureCoverage: history.captureCoverage ?? undefined,
        }),
      },
      products: [],
      entries: [
        {
          kind: 'event',
          turnId: turn.id,
          sequence,
          expectedRevision: 0,
          ...(await prepareRetainedProductJson(
            mount,
            owner,
            join(root, 'runtime/staging'),
            writeRetainedV1({
              protocolVersion: PROTOCOL_VERSION,
              workspaceId,
              threadId: turn.threadId,
              turnId: turn.id,
              requestId: null,
              timestamp: now,
              sequence,
              event: 'turn.completed',
              data: { type: 'turn-completed', stopReason: 'aborted', turn },
            })
          )),
        },
      ],
      reap: { reason: 'offline Workspace recovery', inferredBy: 'workspace-recovery' },
      evidence: governed?.evidence ?? [],
      evidenceContent: [],
      command: null,
      execution: governed?.execution ?? null,
    };
    return {
      kind: 'terminal',
      input,
      prepared: await writers.prepareControlTerminal(db, input, mount, directories),
    };
  }
  const selected = db.sqlite
    .prepare(`SELECT request_id FROM pending_requests WHERE workspace_id=? AND
    ((claim='claimed' AND disposition IS NULL) OR delivery='frozen' OR state='pending' OR delivery='undelivered')
    ORDER BY CASE WHEN claim='claimed' AND disposition IS NULL THEN 0 WHEN delivery='frozen' THEN 1 ELSE 2 END,request_id LIMIT 1`)
    .get(workspaceId) as { request_id: string } | undefined;
  if (!selected) return { kind: 'done' };
  const record = readPendingRequest(db.sqlite, selected.request_id);
  if (!record || record.workspaceId !== workspaceId) throw new ControlProductPreconditionError();
  const pending = listThreadPendingRequests(db.sqlite, workspaceId, record.threadId);
  if ((record.claim === 'claimed' && record.disposition === null) || record.delivery === 'frozen') {
    const command: ControlPendingCommandInput =
      record.delivery === 'frozen' && !(record.claim === 'claimed' && record.disposition === null)
        ? {
            action: 'delivery-unknown',
            workspaceId,
            turnId: record.deliveryTurnId!,
            now,
            expected: pending
              .filter(
                (request) =>
                  request.delivery === 'frozen' && request.deliveryTurnId === record.deliveryTurnId
              )
              .map((request) => ({
                requestId: request.requestId,
                sourceHash: commandInputHash(request),
              })),
          }
        : {
            action: 'settle-unfinished',
            workspaceId,
            now,
            expected: [{ requestId: record.requestId, sourceHash: commandInputHash(record) }],
          };
    const input = { input: command, products: [], entries: [], receipt: null };
    return {
      kind: 'pending',
      input,
      prepared: await writers.prepareControlPendingCommands(
        db,
        [command],
        mount,
        [],
        undefined,
        directories
      ),
    };
  }
  const turnId = allocateEntityId('tu');
  const command = {
    action: 'closeout' as const,
    workspaceId,
    threadId: record.threadId,
    closeoutTurnId: turnId,
    actor: { kind: 'system' as const, id: 'workspace-recovery' },
    now,
    expected: [{ requestId: record.requestId, sourceHash: commandInputHash(record) }],
    expectedThreadCensus: pending.map((request) => request.requestId),
    invalidatingEvents: [{ requestId: record.requestId, event: 'workspace-recovered' }],
  };
  let items: ReturnType<typeof renderPendingOutcomeItems>;
  db.sqlite.exec('SAVEPOINT recovery_projection');
  try {
    const closed = applyPendingCloseout(db.sqlite, {
      ...command,
      usable: (request) => request.requestId === record.requestId,
      invalidatingEvent: () => 'workspace-recovered',
    });
    if (!closed.length) throw new ControlProductPreconditionError();
    items = renderPendingOutcomeItems(closed, turnId, now);
  } finally {
    db.sqlite.exec('ROLLBACK TO recovery_projection');
    db.sqlite.exec('RELEASE recovery_projection');
  }
  const turn = {
    id: turnId,
    owner,
    threadId: record.threadId,
    triggerActor: { kind: 'system' as const, id: 'workspace-recovery', responsibleUserId: null },
    triggerSource: { kind: 'system-input' as const, summary: 'Offline recovery closeout' },
    agentId: null,
    launchId: null,
    configVersion: null,
    items,
    status: 'completed' as const,
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    error: null,
  };
  const entries: ControlProductEntry[] = [];
  for (const item of items)
    entries.push({
      kind: 'item',
      turnId,
      sequence: entries.length + 1,
      expectedRevision: 0,
      ...(await prepareRetainedProductJson(
        mount,
        owner,
        join(root, 'runtime/staging'),
        writeRetainedV1(item)
      )),
    });
  entries.push({
    kind: 'event',
    turnId,
    sequence: 1,
    expectedRevision: 0,
    ...(await prepareRetainedProductJson(
      mount,
      owner,
      join(root, 'runtime/staging'),
      writeRetainedV1({
        protocolVersion: PROTOCOL_VERSION,
        workspaceId,
        threadId: record.threadId,
        turnId,
        requestId: null,
        timestamp: now,
        sequence: 1,
        event: 'turn.completed',
        data: { type: 'turn-completed', stopReason: 'completed', turn },
      })
    )),
  });
  const input: ControlTerminalTransition = {
    owner,
    turn: {
      kind: 'turn',
      expectedRevision: 0,
      record: writeRetainedV1({
        ...turn,
        items: [],
        captureCoverage: { scope: 'workspace', value: 'off' },
      }),
    },
    products: [],
    entries,
    pending: [command],
    reap: { reason: 'offline Workspace recovery', inferredBy: 'workspace-recovery' },
    evidence: [],
    evidenceContent: [],
    command: null,
    execution: null,
  };
  return {
    kind: 'terminal',
    input,
    prepared: await writers.prepareControlTerminal(db, input, mount, directories),
  };
}

/** Applies one prepared original terminal/Pending tuple; its covering native commit proves progress. */
export function applyControlRecoveryHistory(
  db: WorkspaceDb,
  prepared: PreparedControlRecoveryHistory,
  receiptWriters: import('./control-product-writer.js').ControlReceiptWriters,
  applyAdmission: import('./control-product-writer.js').ControlAdmissionApplier,
  writers: ControlRecoveryHistoryApplier,
  workOwner?: Parameters<typeof applyControlTerminal>[5]
): boolean {
  if (!db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  if (prepared.kind === 'done') {
    if (!workOwner) throw new ControlProductPreconditionError();
    workOwner.drainWorkspaceAgents(db.sqlite, db.workspaceId);
    return true;
  }
  if (prepared.kind === 'terminal') {
    writers.applyControlTerminal(
      db,
      prepared.input,
      prepared.prepared,
      receiptWriters,
      false,
      workOwner
    );
    const request = prepared.input.pending?.[0];
    if (request?.action === 'closeout') {
      const after = readPendingRequest(db.sqlite, request.expected![0]!.requestId);
      if (!after || after.state === 'pending' || after.delivery === 'undelivered')
        throw new ControlProductPreconditionError();
    }
  } else {
    const result = writers.applyControlPendingTransition(
      db,
      prepared.input,
      prepared.prepared,
      receiptWriters,
      applyAdmission,
      undefined,
      workOwner
    );
    if (!result.requestIds.length) throw new ControlProductPreconditionError();
  }
  return false;
}
