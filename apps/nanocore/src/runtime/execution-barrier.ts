import { existsSync, statSync } from 'node:fs';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { nanohostTarget } from '../storage/workspace-target.js';

const MAX_OCCURRENCE_REF_LENGTH = 160;
const NANOHOST_OWNER_SETTING_KEY = 'storage.server-owner:nanohost';

const ATTEMPT_COLUMNS = `attempt_id AS attemptId, workspace_id AS workspaceId, thread_id AS threadId,
  turn_id AS turnId, launch_id AS launchId, phase, disposition, terminal_cause AS terminalCause`;

const SANDBOX_COLUMNS = `sandbox_runtime_id AS id, runtime_target_id AS runtimeTargetId,
  sandbox_binding_ref AS sandboxBindingRef, lifecycle_state AS state,
  stop_deadline_at AS stopDeadlineAt, whole_retirement_pinned AS wholeRetirementPinned`;

function refuse(code: ApprovedStorageRefusalCode, check: string, stage: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage });
}

const boundedRef = (ref: string): string =>
  ref.length > 0 && ref.length <= MAX_OCCURRENCE_REF_LENGTH
    ? ref
    : refuse('recovery_required', 'execution-barrier.ref-length', 'load');

export interface ExecutionAttemptSummary {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string | null;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly terminalCause: string | null;
}

export interface AttemptSandboxClaim {
  readonly id: string;
  readonly state: string;
  readonly ref: string;
  readonly stopDeadlineAt: string | null;
  readonly runtimeTargetId: string;
  readonly sandboxBindingRef: string;
}

export interface AttemptVolumeClaim {
  readonly storageRef: string;
  readonly state: string;
  readonly revision: number;
  readonly deleteDeadlineAt: string | null;
  readonly runtimeTargetId: string;
  readonly currentSandboxBindingRef: string | null;
}

/**
 * Single owner query for the live NanoHost claims of one Execution attempt (used by abandonment,
 * Cleanup view, live Task settlement, and whole-deployment restore). Callers must verify Host
 * store readability first so an unreadable store is never confused with no claims.
 */
export function heldClaimsOfAttempt(
  host: StorageReadTx,
  attempt: Pick<
    ExecutionAttemptSummary,
    'attemptId' | 'workspaceId' | 'threadId' | 'turnId' | 'launchId'
  >,
  dbGeneration?: number
): {
  readonly sandboxes: readonly AttemptSandboxClaim[];
  readonly volumes: readonly AttemptVolumeClaim[];
  readonly unlinkedSessionRefs: readonly string[];
} {
  const sandboxes: AttemptSandboxClaim[] = [];
  const unlinkedSessionRefs: string[] = [];
  const participants = host.all<{
    workspaceId: string;
    dbGeneration: number;
    sandboxIncarnation: string;
    participantId: string;
    threadId: string;
    turnId: string;
    originalLaunchRef: string;
    state: 'claimed' | 'closing' | 'disposed';
  }>(
    `SELECT workspace_id AS workspaceId, db_generation AS dbGeneration,
            sandbox_incarnation AS sandboxIncarnation, participant_id AS participantId,
            thread_id AS threadId, turn_id AS turnId, original_launch_ref AS originalLaunchRef, state
     FROM sandbox_participants WHERE attempt_id = ?
     ORDER BY sandbox_incarnation ASC, participant_id ASC`,
    attempt.attemptId
  );

  for (const p of participants) {
    if (
      p.workspaceId !== attempt.workspaceId ||
      (dbGeneration !== undefined && p.dbGeneration !== dbGeneration) ||
      p.threadId !== attempt.threadId ||
      p.turnId !== attempt.turnId ||
      attempt.launchId === null ||
      p.originalLaunchRef !== attempt.launchId
    )
      refuse('recovery_required', 'execution-barrier.participant-scope', 'load');
    const sb = host.get<{
      id: string;
      runtimeTargetId: string;
      sandboxBindingRef: string;
      state: string;
      stopDeadlineAt: string | null;
      wholeRetirementPinned: 0 | 1;
    }>(
      `SELECT ${SANDBOX_COLUMNS} FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`,
      p.sandboxIncarnation
    );
    if (!sb) refuse('recovery_required', 'execution-barrier.sandbox-missing', 'load');
    const otherSiblingOpen =
      host.get(
        `SELECT 1 FROM sandbox_participants
         WHERE sandbox_incarnation = ? AND state <> 'disposed' AND thread_id <> ? LIMIT 1`,
        sb.id,
        attempt.threadId
      ) !== undefined;
    if (
      p.state === 'disposed' &&
      (sb.state === 'stopped' || sb.wholeRetirementPinned !== 1 || otherSiblingOpen)
    )
      continue;
    if (p.state !== 'disposed' && sb.state === 'stopped')
      refuse('recovery_required', 'execution-barrier.stopped-sandbox-open-member', 'load');
    sandboxes.push({
      ...sb,
      ref: boundedRef(`participant:${p.participantId}@${p.sandboxIncarnation}`),
    });
  }

  // Keep non-cleaned Backend sessions with a binding as claims when no participant row exists yet.
  if (participants.length === 0) {
    for (const session of host.all<{ runtimeTargetId: string | null; sandboxBindingRef: string }>(
      `SELECT runtime_target_id AS runtimeTargetId, sandbox_binding_ref AS sandboxBindingRef
       FROM worker_backend_sessions
       WHERE attempt_id = ? AND state <> 'cleaned' AND sandbox_binding_ref IS NOT NULL`,
      attempt.attemptId
    )) {
      const matched = host.all<{
        id: string;
        runtimeTargetId: string;
        sandboxBindingRef: string;
        state: string;
        stopDeadlineAt: string | null;
        wholeRetirementPinned: 0 | 1;
      }>(
        `SELECT ${SANDBOX_COLUMNS} FROM sandbox_runtime_records
         WHERE sandbox_binding_ref = ? AND (? IS NULL OR runtime_target_id = ?) AND lifecycle_state <> 'stopped'
         ORDER BY sandbox_runtime_id ASC`,
        session.sandboxBindingRef,
        session.runtimeTargetId,
        session.runtimeTargetId
      );
      if (matched.length === 0) {
        unlinkedSessionRefs.push(boundedRef(`sandbox:${session.sandboxBindingRef}`));
      } else {
        for (const sb of matched) sandboxes.push({ ...sb, ref: boundedRef(`sandbox:${sb.id}`) });
      }
    }
  }

  // Volumes linked strictly by (storage_ref, attachment_generation). Volume proves target identity;
  // matching Sandbox supplies origin_physical_epoch (never inferred from Volume or current Host).
  const volumes = host.all<AttemptVolumeClaim>(
    `SELECT b.storage_ref AS storageRef, b.state, b.revision, b.delete_deadline_at AS deleteDeadlineAt,
            b.runtime_target_id AS runtimeTargetId, b.current_sandbox_binding_ref AS currentSandboxBindingRef
     FROM worker_storage_bindings b
     WHERE b.workspace_id = ? AND b.state NOT IN ('idle', 'purged')
       AND ((? IS NOT NULL AND EXISTS (
              SELECT 1 FROM worker_storage_contributors c
              WHERE c.storage_ref = b.storage_ref AND c.attachment_generation = b.attachment_generation
                AND c.reservation_launch_id = ?))
         OR EXISTS (
              SELECT 1 FROM sandbox_participants p
              WHERE p.storage_ref = b.storage_ref AND p.attachment_generation = b.attachment_generation
                AND p.workspace_id = ? AND (? IS NULL OR p.db_generation = ?)
                AND p.attempt_id = ? AND p.state <> 'disposed'))
     ORDER BY b.storage_ref ASC`,
    attempt.workspaceId,
    attempt.launchId,
    attempt.launchId,
    attempt.workspaceId,
    dbGeneration ?? null,
    dbGeneration ?? null,
    attempt.attemptId
  );

  return { sandboxes, volumes, unlinkedSessionRefs };
}

/** Admitted NanoHost store state derived from Core owner evidence and Data Root files. */
export function nanoHostStoreStatusInCoreTx(
  coreTx: StorageReadTx,
  dataRoot: string
): 'never-created' | 'present' | 'unavailable' {
  const hostDbPath = nanohostTarget(dataRoot).dbPath;
  const recorded =
    coreTx.get(
      'SELECT 1 FROM server_settings WHERE key = ? LIMIT 1',
      NANOHOST_OWNER_SETTING_KEY
    ) !== undefined;
  if (existsSync(hostDbPath)) {
    try {
      return statSync(hostDbPath).size > 0 ? 'present' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
  return recorded ||
    existsSync(`${hostDbPath}-wal`) ||
    existsSync(`${hostDbPath}-shm`) ||
    existsSync(`${hostDbPath}-journal`)
    ? 'unavailable'
    : 'never-created';
}

/** Counts open or closing Execution attempts for one Workspace in Core DB (even without NanoHost). */
export function countUnclosedWorkspaceAttemptsInTx(
  coreTx: StorageReadTx,
  workspaceId: string
): number {
  const row = coreTx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM scheduler_execution_attempts WHERE workspace_id = ? AND phase <> 'closed'`,
    workspaceId
  );
  if (!row) refuse('recovery_required', 'execution-barrier.workspace-attempts', 'load');
  return row.count;
}

/** Read-only Storage Worker / staged restore views passed into the Execution Task barrier. */
export interface ExecutionBarrierView {
  readonly coreTx?: StorageReadTx | undefined;
  readonly nanohostTx?: StorageReadTx | undefined;
  readonly nanohostUnavailable?: boolean | undefined;
  readonly dataRoot?: string | undefined;
}

/** Read-only Task Execution barrier verdict owned by Execution. */
export interface ThreadExecutionBarrier {
  readonly status: 'clean' | 'waiting' | 'quarantined' | 'unknown';
  readonly hasLiveWork: boolean;
  readonly hasHeldClaims: boolean;
  readonly unresolvedIds: readonly string[];
}

function isBeforeBound(boundIso: string | null, nowMs: number): boolean {
  if (boundIso === null) return false;
  const boundMs = Date.parse(boundIso);
  if (!Number.isFinite(boundMs)) refuse('recovery_required', 'execution-barrier.bound', 'load');
  return nowMs < boundMs;
}

function resolveBarrierHostTx(
  view: ExecutionBarrierView,
  coreTx: StorageReadTx
): StorageReadTx | null {
  if (view.dataRoot !== undefined) {
    const status = nanoHostStoreStatusInCoreTx(coreTx, view.dataRoot);
    if (status === 'unavailable')
      refuse('recovery_required', 'execution-barrier.nanohost-unavailable', 'load');
    if (status === 'never-created') return null;
    if (view.nanohostUnavailable || !view.nanohostTx)
      refuse('recovery_required', 'execution-barrier.nanohost-view', 'load');
    return view.nanohostTx;
  }
  if (view.nanohostUnavailable)
    refuse('recovery_required', 'execution-barrier.nanohost-unavailable', 'load');
  if (view.nanohostTx) return view.nanohostTx;
  if (coreTx.get('SELECT 1 FROM server_settings WHERE key = ? LIMIT 1', NANOHOST_OWNER_SETTING_KEY))
    refuse('recovery_required', 'execution-barrier.nanohost-view', 'load');
  return null;
}

/**
 * Evaluates Execution's live or staged-restore cleanup barrier for one Task Thread using the
 * shared `heldClaimsOfAttempt` owner query. Under `onProofUnavailable: 'unknown'` (authorized
 * Goal reads), missing or inconsistent Host proof projects as unknown instead of failing the read.
 */
export function readThreadExecutionBarrierInTx(
  view: ExecutionBarrierView,
  input: {
    readonly workspaceId: string;
    readonly dbGeneration: number;
    readonly threadId: string;
    readonly now: string;
    readonly mode: 'live' | 'whole-deployment-restore';
    readonly onProofUnavailable?: 'throw' | 'unknown' | undefined;
  }
): ThreadExecutionBarrier {
  const evaluate = (): ThreadExecutionBarrier => {
    const coreTx = view.coreTx;
    if (!coreTx) refuse('recovery_required', 'execution-barrier.core-view', 'load');
    const hostTx = resolveBarrierHostTx(view, coreTx);
    const nowMs = Date.parse(input.now);
    if (!Number.isFinite(nowMs)) refuse('recovery_required', 'execution-barrier.clock', 'load');

    const attempts = coreTx.all<ExecutionAttemptSummary & { readonly deadline: string | null }>(
      `SELECT ${ATTEMPT_COLUMNS}, deadline
       FROM scheduler_execution_attempts WHERE workspace_id = ? AND thread_id = ?
       ORDER BY created_at ASC, attempt_id ASC`,
      input.workspaceId,
      input.threadId
    );
    const attemptIds = new Set(attempts.map((a) => a.attemptId));
    if (hostTx) {
      for (const { attemptId } of hostTx.all<{ attemptId: string }>(
        `SELECT attempt_id AS attemptId FROM sandbox_participants
         WHERE workspace_id = ? AND db_generation = ? AND thread_id = ? AND state <> 'disposed'`,
        input.workspaceId,
        input.dbGeneration,
        input.threadId
      )) {
        if (!attemptIds.has(attemptId))
          refuse('recovery_required', 'execution-barrier.orphan-participant', 'load');
      }
      for (const { attemptId } of hostTx.all<{ attemptId: string }>(
        `SELECT attempt_id AS attemptId FROM worker_backend_sessions
         WHERE workspace_id = ? AND thread_id = ? AND state <> 'cleaned' AND sandbox_binding_ref IS NOT NULL`,
        input.workspaceId,
        input.threadId
      )) {
        if (!attemptIds.has(attemptId))
          refuse('recovery_required', 'execution-barrier.orphan-session', 'load');
      }
    }

    let waiting = false;
    let hasLiveWork = false;
    let hasHeldClaims = false;
    const unresolvedSet = new Set<string>();

    for (const attempt of attempts) {
      if (attempt.phase !== 'closed') {
        if (input.mode === 'whole-deployment-restore') {
          refuse('recovery_required', 'execution-barrier.restore-unclosed-attempt', 'load');
        }
        hasLiveWork = true;
        hasHeldClaims = true;
        if (attempt.phase === 'open') waiting = true;
      }

      let attemptQuarantined = false;
      if (hostTx) {
        const claims = heldClaimsOfAttempt(hostTx, attempt, input.dbGeneration);
        const lostBySandbox = new Map<
          string,
          { claim: AttemptSandboxClaim; boundIso: string | null; quarantined: boolean }
        >();

        for (const claim of claims.sandboxes) {
          hasLiveWork = true;
          hasHeldClaims = true;
          if (input.mode === 'whole-deployment-restore') {
            unresolvedSet.add(claim.ref);
            lostBySandbox.set(claim.id, { claim, boundIso: null, quarantined: true });
            attemptQuarantined = true;
            continue;
          }
          if (claim.state !== 'lost') {
            waiting = true;
            continue;
          }
          const boundIso = claim.stopDeadlineAt ?? attempt.deadline;
          if (isBeforeBound(boundIso, nowMs)) {
            lostBySandbox.set(claim.id, { claim, boundIso, quarantined: false });
            waiting = true;
          } else {
            unresolvedSet.add(claim.ref);
            lostBySandbox.set(claim.id, { claim, boundIso, quarantined: true });
            attemptQuarantined = true;
          }
        }

        for (const ref of claims.unlinkedSessionRefs) {
          hasLiveWork = true;
          hasHeldClaims = true;
          if (input.mode === 'whole-deployment-restore') {
            unresolvedSet.add(ref);
            attemptQuarantined = true;
          } else {
            waiting = true;
          }
        }

        for (const volume of claims.volumes) {
          hasLiveWork = true;
          hasHeldClaims = true;
          const matching = [...lostBySandbox.values()].find(
            ({ claim }) =>
              volume.currentSandboxBindingRef !== null &&
              claim.sandboxBindingRef === volume.currentSandboxBindingRef &&
              claim.runtimeTargetId === volume.runtimeTargetId
          );
          if (input.mode === 'whole-deployment-restore') {
            unresolvedSet.add(boundedRef(`volume:${volume.storageRef}`));
            attemptQuarantined = true;
          } else if (volume.state === 'unknown') {
            if (
              !isBeforeBound(
                volume.deleteDeadlineAt ?? matching?.boundIso ?? attempt.deadline,
                nowMs
              )
            ) {
              unresolvedSet.add(boundedRef(`volume:${volume.storageRef}`));
              attemptQuarantined = true;
            } else {
              waiting = true;
            }
          } else if (volume.state === 'attached' && matching?.quarantined) {
            unresolvedSet.add(boundedRef(`volume:${volume.storageRef}`));
            attemptQuarantined = true;
          } else {
            waiting = true;
          }
        }
      }

      if (
        input.mode !== 'whole-deployment-restore' &&
        attempt.phase === 'closing' &&
        !attemptQuarantined
      )
        waiting = true;
    }

    const unresolvedIds = [...unresolvedSet].sort();
    if (waiting)
      return { status: 'waiting', hasLiveWork: true, hasHeldClaims: true, unresolvedIds: [] };
    if (unresolvedIds.length > 0)
      return { status: 'quarantined', hasLiveWork: true, hasHeldClaims: true, unresolvedIds };
    return { status: 'clean', hasLiveWork, hasHeldClaims, unresolvedIds: [] };
  };

  if ((input.onProofUnavailable ?? 'throw') === 'throw') return evaluate();
  try {
    return evaluate();
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'recovery_required')
      return { status: 'unknown', hasLiveWork: true, hasHeldClaims: true, unresolvedIds: [] };
    throw error;
  }
}
