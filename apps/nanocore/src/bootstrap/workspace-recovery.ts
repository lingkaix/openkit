import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isEntityId, WorkspaceIdSchema } from '@openkit/protocol';
import { syncCanonicalDirectory } from '@openkit/storage';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { workspaceRecoveryCandidateDigest } from '../storage/data-root-backup.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { bindWorkspaceSqlite, openWorkspaceReadDb, readWorkspaceLifecycle } from '../storage/db.js';
import { abandonCapture, inspectCapture } from '../storage/workspace-capture-protection.js';
import {
  isUnresolvedRecoveryExecution,
  listRecoveryExecutions,
  openRecoveryDatabase,
  type RecoveryExecution,
  readFinishedDeletedWorkspaceRecovery,
  readRecoveryExecution,
} from '../storage/workspace-recovery-journal.js';
import {
  hasActiveWorkspaceDeletionRequest,
  listAllWorkspaceDeletionRequests,
} from '../workspace-deletion-request.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { isScopeAdmitted, refuseScope, scopeAdmissionFailures } from './readiness.js';

/** Only owned seal absence permits abandonment; a retired publication also owes durable absence. */
function captureSealIsAbsent(
  dataRoot: string,
  workspaceId: string,
  captureId: string,
  synchronizeAbsence = false,
  options?: { readonly refuseOnSyncFailure?: boolean }
) {
  const absent = (parent: string) => {
    if (synchronizeAbsence) {
      try {
        syncCanonicalDirectory(parent);
      } catch {
        // Unproved absence stays pending so the normal census retains its exact retry origin.
        if (options?.refuseOnSyncFailure ?? true) {
          refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
        }
        return false;
      }
    }
    return true;
  };
  if (!isEntityId('wsbak', captureId)) throw new Error('Invalid automatic capture identity.');
  let path = dataRoot;
  for (const part of ['server', 'backups', 'workspaces', workspaceId, captureId]) {
    path = join(path, part);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Automatic capture directory is unavailable.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absent(dirname(path));
      throw error;
    }
  }
  try {
    lstatSync(join(path, 'seal.json'));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absent(path);
    throw error;
  }
}

/**
 * Restores registry-owned retirement exclusion before any scoped migration, content load or recovery.
 * @param input Verified Core authority; its Root owns the native mutation scope.
 * @throws When retired registry identity cannot be established; no retained Workspace is opened.
 */
export function restoreWorkspaceRetirementAdmission(input: { readonly coreDb: CoreDb }): void {
  const rows = input.coreDb.sqlite
    .prepare("SELECT workspace_id AS workspaceId FROM workspace_registry WHERE status = 'retired'")
    .all() as Array<{ workspaceId: string }>;
  for (const row of rows) {
    const workspaceId = WorkspaceIdSchema.parse(row.workspaceId);
    refuseScope(input.coreDb.dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
    getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(
      input.coreDb.dataRoot,
      workspaceId
    );
  }
}

/** Rebuilds quarantine and the same mutation fence from retained recovery before scoped opens or scanners. */
export function restoreWorkspaceRecoveryAdmission(core: CoreDb): void {
  const registered = new Set(
    core.sqlite
      .prepare(
        "SELECT workspace_id FROM workspace_registry WHERE status='active' AND active_db_generation IS NOT NULL AND lifecycle_state <> 'deleted'"
      )
      .pluck()
      .all() as string[]
  );
  const workspaces = join(core.dataRoot, 'workspaces');
  for (const entry of existsSync(workspaces)
    ? readdirSync(workspaces, { withFileTypes: true })
    : []) {
    if (entry.isDirectory() && entry.name !== '.staging' && !registered.has(entry.name))
      refuseScope(core.dataRoot, { scope: 'workspace', id: entry.name, check: 'recovery' });
  }
  // Root namespaces are refusal addresses, never recovery or serving authority.
  // NanoHost retirement inspections share the v1 definition but use their request ID as
  // work_id. Exclude only a settled, forgotten inspection with its exact linked receipt.
  const namespaces = drizzle(core.sqlite).all<{ workspaceId: string }>(sql`
      SELECT DISTINCT e.work_id AS workspaceId FROM control_executions e
      WHERE e.definition_version GLOB 'core-workspace-recovery/*'
        AND NOT EXISTS (
          SELECT 1 FROM control_execution_steps s
          JOIN host_desired_objects h ON h.object_id = e.work_id
          WHERE e.definition_version = 'core-workspace-recovery/v1' AND e.phase = 'closed'
            AND e.id = 'storage-inspect:' || e.work_id
            AND length(e.work_id) = 64 AND e.work_id NOT GLOB '*[^0-9a-f]*'
            AND h.kind = 'storage' AND h.want = 'forget'
            AND h.settled_at IS NOT NULL AND h.forgotten_at IS NOT NULL
            AND s.execution_id = e.id
          GROUP BY s.execution_id
          HAVING count(*) = 2 AND sum(s.state = 'completed') = 2
            AND sum(json_extract(s.control_json, '$.definitionVersion') = e.definition_version) = 2
            AND sum(json_extract(s.control_json, '$.workId') = e.work_id) = 2
            AND sum(json_extract(s.invocation_json, '$.carriage.operation') = 'storage.inspect') = 2
            AND sum(json_extract(s.invocation_json, '$.carriage.requestId') = e.work_id) = 2
            AND sum(json_extract(s.control_json, '$.kind') = 'inspect-cleanup'
              AND s.step_id = 'effect:' || e.work_id AND s.inspected_execution_id IS NULL) = 1
            AND sum(json_extract(s.control_json, '$.kind') = 'consume-receipt'
              AND s.step_id = 'effect:' || e.work_id || ':consume'
              AND s.inspected_execution_id = e.id AND s.inspected_step_id = 'effect:' || e.work_id) = 1
        )`);
  const rows: RecoveryExecution[] = [];
  const opaque = new Set<string>();
  for (const { workspaceId } of namespaces) {
    WorkspaceIdSchema.parse(workspaceId);
    try {
      const scoped = listRecoveryExecutions(core, workspaceId);
      if (!scoped.length) throw new Error('Recovery journal scope is unavailable.');
      rows.push(...scoped);
    } catch {
      opaque.add(workspaceId);
      refuseScope(core.dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
    }
  }
  const unresolved = rows.filter(isUnresolvedRecoveryExecution);
  for (const row of unresolved)
    refuseScope(core.dataRoot, { scope: 'workspace', id: row.workspace_id, check: 'recovery' });
  const captureOrigins = new Map<string, string>();
  // The same exact current deletion/result join binds sealed-target inspection and fence rejoin.
  const finishedDeletedRecoveries = (workspaceId: string) => {
    const registry = getWorkspaceRegistryLifecycleFact(core, workspaceId);
    return listAllWorkspaceDeletionRequests(core.dataRoot)
      .filter(
        (deletion) =>
          deletion.workspaceId === workspaceId &&
          registry?.status === 'active' &&
          registry.ownerUserId === deletion.originalOwnerUserId &&
          registry.registryRevision === deletion.expectedRegistryRevision + 3
      )
      .map((deletion) => readFinishedDeletedWorkspaceRecovery(core, deletion))
      .filter((row) => row !== undefined);
  };
  // Capture protection also survives a failure before complete bundle facts can be recorded in Core.
  for (const id of registered) {
    if (opaque.has(id)) continue;
    if (!isScopeAdmitted(core.dataRoot, 'workspace', id)) {
      const failure = scopeAdmissionFailures(core.dataRoot).find(
        (row) => row.scope === 'workspace' && row.id === id && row.check !== 'index'
      );
      // A repeated census may re-read capture facts, never a refused target candidate.
      if (failure?.check !== 'recovery' || unresolved.some((row) => row.workspace_id === id))
        continue;
    }
    let db: Database.Database | undefined;
    try {
      if (!isScopeAdmitted(core.dataRoot, 'workspace', id)) {
        const finished = finishedDeletedRecoveries(id);
        if (
          finished.length === 1 &&
          finished[0]!.proof.candidateDigest ===
            workspaceRecoveryCandidateDigest(join(workspaces, id))
        )
          continue;
      }
      db = openWorkspaceReadDb(core.dataRoot, id).sqlite;
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='workspace_capture_records'").get()) {
        // This scan precedes scoped migrations: old rows cannot prove automatic origin.
        const columns = db.pragma('table_info(workspace_capture_records)') as { name: string }[];
        if (columns.some((column) => column.name === 'origin')) {
          const automatic = db
            .prepare(
              "SELECT capture_id FROM workspace_capture_records WHERE state='active' AND origin='automatic'"
            )
            .all() as { capture_id: string }[];
          const unsealed = automatic.filter((row) =>
            captureSealIsAbsent(core.dataRoot, id, row.capture_id)
          );
          if (unsealed.length && readWorkspaceLifecycle(core.sqlite, id)?.state === 'active') {
            const path = db.name;
            db.close();
            // Startup still owns the data-root lock; native and request producers have not started.
            db = openRecoveryDatabase(path);
            const writer = bindWorkspaceSqlite(db, core.dataRoot, id);
            for (const row of unsealed) abandonCapture(writer, id, row.capture_id);
          }
        }
        const active = db
          .prepare("SELECT capture_id FROM workspace_capture_records WHERE state='active'")
          .all() as { capture_id: string }[];
        // Publication can close before retiring its original seal. That interrupted
        // abandonment stays quarantined until exact recovery proves durable absence.
        const retiring = (
          db
            .prepare("SELECT capture_id FROM workspace_capture_records WHERE state='abandoned'")
            .all() as { capture_id: string }[]
        ).filter((row) => !captureSealIsAbsent(core.dataRoot, id, row.capture_id, true));
        const pending = [...active, ...retiring];
        if (pending.length) {
          if (pending.length === 1) {
            const capture = inspectCapture(
              bindWorkspaceSqlite(db, core.dataRoot, id),
              id,
              pending[0]!.capture_id
            );
            if (capture) captureOrigins.set(id, capture.captureId);
          }
          refuseScope(core.dataRoot, { scope: 'workspace', id, check: 'recovery' });
        }
      }
    } catch {
      refuseScope(core.dataRoot, { scope: 'workspace', id, check: 'database' });
    } finally {
      db?.close();
    }
  }
  // Already-refused captures skip reopening above; their existing refusal still closes every producer.
  for (const failure of scopeAdmissionFailures(core.dataRoot)) {
    if (failure.scope !== 'workspace' || failure.check === 'index') continue;
    if (opaque.has(failure.id)) {
      getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(
        core.dataRoot,
        failure.id,
        'capture'
      );
      continue;
    }
    const owners = unresolved.filter((row) => row.workspace_id === failure.id);
    if (failure.check === 'recovery' && owners.length === 1) {
      const owner = owners[0]!;
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(
        core.dataRoot,
        failure.id,
        owner.admission_id.startsWith('wsbak_')
          ? { captureId: owner.admission_id }
          : {
              admissionId: owner.admission_id,
              revision: owner.revision - (owner.state === 'prepared' ? 0 : 1),
              candidateRef: owner.candidate_ref,
            }
      );
    } else if (
      failure.check === 'recovery' &&
      owners.length === 0 &&
      captureOrigins.has(failure.id)
    ) {
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(core.dataRoot, failure.id, {
        captureId: captureOrigins.get(failure.id)!,
      });
    } else if (failure.check === 'recovery' && owners.length === 0) {
      // A committed original recovery may still owe serving activation. Rejoin its exact
      // retained admission, never infer permission from a generic closed gate or id prefix.
      const finished = finishedDeletedRecoveries(failure.id);
      if (finished.length === 1) {
        const owner = finished[0]!;
        getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(core.dataRoot, failure.id, {
          admissionId: owner.admission_id,
          revision: owner.revision - 1,
          candidateRef: owner.candidate_ref,
        });
      } else if (
        !getControlStoreWorkerClient().isWorkspaceMutationClosed(
          core.dataRoot,
          failure.id,
          'capture'
        )
      )
        getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(
          core.dataRoot,
          failure.id,
          'capture'
        );
    } else if (
      failure.check === 'recovery' &&
      getControlStoreWorkerClient().isWorkspaceMutationClosed(core.dataRoot, failure.id, 'capture')
    ) {
    } else
      getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(
        core.dataRoot,
        failure.id,
        failure.check === 'retired' ? 'ordinary' : 'capture'
      );
  }
}

/**
 * Evaluates all history-sized live capture-abandon preconditions off Main using the owners'
 * single predicates (shared with boot) and returns only a bounded verdict.
 */
export function evaluateLiveWorkspaceCaptureAbandonState(
  core: CoreDb,
  workspaceId: string,
  captureId: string,
  withWorkspace: <T>(inspect: (wsDb: WorkspaceDb) => T) =>
    | {
        readonly ok: true;
        readonly workspaceRevision: number;
        readonly workspace: { readonly id: string; readonly createdAt: string };
        readonly value: T;
      }
    | {
        readonly ok: false;
        readonly reason: 'recovery-required' | 'workspace-unavailable' | 'workspace-moved-out';
      }
):
  | {
      readonly ok: true;
      readonly workspaceRevision: number;
      readonly workspace: { readonly id: string; readonly createdAt: string };
      readonly capture: {
        readonly captureId: string;
        readonly state: 'active' | 'abandoned';
        readonly origin: 'manual' | 'automatic';
      };
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'recovery-required'
        | 'request-conflict'
        | 'workspace-unavailable'
        | 'workspace-moved-out';
    } {
  try {
    const coreDrizzle = drizzle(core.sqlite);
    const exactRecovery = coreDrizzle.get<{ found: number }>(sql`
      SELECT 1 AS found
      FROM control_execution_steps s
      JOIN control_executions e ON e.id = s.execution_id
      WHERE (e.definition_version GLOB 'core-workspace-recovery/*'
        OR json_extract(s.control_json, '$.definitionVersion') GLOB 'core-workspace-recovery/*')
        AND json_extract(s.invocation_json, '$.carriage.requestId') = ${captureId}
      LIMIT 1
    `);
    if (exactRecovery) return { ok: false, reason: 'recovery-required' };

    // LEFT JOIN keeps zero-step recovery roots (for example core-workspace-recovery/v2 without steps)
    // visible as a null id so unsupported recovery definitions always fail closed.
    const scopedRecoveryIds = coreDrizzle.all<{ id: unknown }>(sql`
      SELECT DISTINCT json_extract(s.invocation_json, '$.carriage.requestId') AS id
      FROM control_executions e
      LEFT JOIN control_execution_steps s ON s.execution_id = e.id
      WHERE (e.definition_version GLOB 'core-workspace-recovery/*'
        OR json_extract(s.control_json, '$.definitionVersion') GLOB 'core-workspace-recovery/*')
        AND e.work_id = ${workspaceId}
    `);
    for (const row of scopedRecoveryIds) {
      if (typeof row.id !== 'string' || row.id.length === 0) {
        return { ok: false, reason: 'recovery-required' };
      }
      const execution = readRecoveryExecution(core, row.id);
      if (
        !execution ||
        execution.admission_id === captureId ||
        execution.workspace_id !== workspaceId ||
        isUnresolvedRecoveryExecution(execution)
      ) {
        return { ok: false, reason: 'recovery-required' };
      }
    }

    const inspected = withWorkspace((wsDb) => {
      const wsDrizzle = drizzle(wsDb.sqlite);
      const table = wsDrizzle.get<{ found: number }>(sql`
        SELECT 1 AS found
        FROM sqlite_master
        WHERE type = 'table' AND name = 'workspace_capture_records'
      `);
      if (!table) return { ok: false as const, reason: 'recovery-required' as const };
      const rows = wsDrizzle.all<{ captureId: unknown }>(sql`
        SELECT capture_id AS captureId
        FROM workspace_capture_records
        WHERE capture_id = ${captureId} OR state IS NOT 'finished'
      `);
      let target:
        | {
            readonly captureId: string;
            readonly state: 'active' | 'abandoned';
            readonly origin: 'manual' | 'automatic';
          }
        | undefined;
      const otherAbandonedCaptureIds: string[] = [];
      for (const row of rows) {
        if (typeof row.captureId !== 'string' || row.captureId.trim().length === 0) {
          return { ok: false as const, reason: 'recovery-required' as const };
        }
        const record = inspectCapture(wsDb, workspaceId, row.captureId);
        if (!record) return { ok: false as const, reason: 'recovery-required' as const };
        if (record.captureId === captureId) {
          if (target) return { ok: false as const, reason: 'recovery-required' as const };
          if (record.state === 'finished') {
            return { ok: false as const, reason: 'request-conflict' as const };
          }
          target = {
            captureId: record.captureId,
            state: record.state,
            origin: record.origin,
          };
        } else if (record.state === 'active') {
          return { ok: false as const, reason: 'recovery-required' as const };
        } else if (record.state === 'abandoned') {
          otherAbandonedCaptureIds.push(record.captureId);
        } else {
          return { ok: false as const, reason: 'recovery-required' as const };
        }
      }
      if (!target) return { ok: false as const, reason: 'recovery-required' as const };
      return { ok: true as const, target, otherAbandonedCaptureIds };
    });
    if (!inspected.ok) return inspected;
    if (!inspected.value.ok) return inspected.value;

    for (const id of [captureId, ...inspected.value.otherAbandonedCaptureIds]) {
      if (
        !captureSealIsAbsent(core.dataRoot, workspaceId, id, true, { refuseOnSyncFailure: false })
      ) {
        return { ok: false, reason: 'recovery-required' };
      }
    }

    if (hasActiveWorkspaceDeletionRequest(core.dataRoot, workspaceId)) {
      return { ok: false, reason: 'recovery-required' };
    }

    return {
      ok: true,
      workspaceRevision: inspected.workspaceRevision,
      workspace: inspected.workspace,
      capture: inspected.value.target,
    };
  } catch {
    return { ok: false, reason: 'recovery-required' };
  }
}
