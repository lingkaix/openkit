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

export interface AttemptUnlinkedSessionClaim {
  readonly attemptId: string;
  readonly state: string;
  readonly sandboxBindingRef: string;
  readonly sandboxRuntimeId: string | null;
  readonly sandboxStopped: boolean;
}

interface ParticipantClaimRow {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly sandboxId: string;
  readonly sandboxIncarnation: string;
  readonly participantId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly originalLaunchRef: string;
  readonly storageRef: string | null;
  readonly attachmentGeneration: number | null;
  readonly state: 'claimed' | 'closing' | 'disposed';
}

const PARTICIPANT_COLUMNS = `workspace_id AS workspaceId, db_generation AS dbGeneration,
  sandbox_id AS sandboxId, sandbox_incarnation AS sandboxIncarnation,
  participant_id AS participantId, thread_id AS threadId, turn_id AS turnId,
  attempt_id AS attemptId, original_launch_ref AS originalLaunchRef,
  storage_ref AS storageRef, attachment_generation AS attachmentGeneration, state`;

const LIVE_VOLUME_PREDICATE = `(b.state IN ('attached', 'purge-pending') OR b.writer_hold <> 0
  OR (b.state = 'unknown' AND b.current_sandbox_binding_ref IS NOT NULL))`;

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
  dbGeneration?: number,
  preloadedParticipants?: readonly ParticipantClaimRow[]
): {
  readonly sandboxes: readonly AttemptSandboxClaim[];
  readonly volumes: readonly AttemptVolumeClaim[];
  readonly unlinkedSessions: readonly AttemptUnlinkedSessionClaim[];
} {
  const sandboxes: AttemptSandboxClaim[] = [];
  const unlinkedSessions: AttemptUnlinkedSessionClaim[] = [];
  const byKey = new Map<string, ParticipantClaimRow>();
  const addParticipant = (row: ParticipantClaimRow) => {
    byKey.set(`${row.sandboxIncarnation}\0${row.participantId}`, row);
  };

  if (preloadedParticipants !== undefined) {
    for (const row of preloadedParticipants) addParticipant(row);
  } else if (dbGeneration !== undefined) {
    for (const row of host.all<ParticipantClaimRow>(
      `SELECT ${PARTICIPANT_COLUMNS} FROM sandbox_participants
       WHERE workspace_id = ? AND db_generation = ? AND thread_id = ?`,
      attempt.workspaceId,
      dbGeneration,
      attempt.threadId
    )) {
      if (row.attemptId === attempt.attemptId) addParticipant(row);
    }
  } else {
    for (const row of host.all<ParticipantClaimRow>(
      `SELECT ${PARTICIPANT_COLUMNS} FROM sandbox_participants
       WHERE workspace_id = ? AND thread_id = ?`,
      attempt.workspaceId,
      attempt.threadId
    )) {
      if (row.attemptId === attempt.attemptId) addParticipant(row);
    }
  }
  if (attempt.launchId !== null) {
    const byLaunch = host.get<ParticipantClaimRow>(
      `SELECT ${PARTICIPANT_COLUMNS} FROM sandbox_participants WHERE original_launch_ref = ?`,
      attempt.launchId
    );
    if (byLaunch) addParticipant(byLaunch);
  }

  const participants = [...byKey.values()].sort((a, b) =>
    a.sandboxIncarnation !== b.sandboxIncarnation
      ? a.sandboxIncarnation < b.sandboxIncarnation
        ? -1
        : 1
      : a.participantId < b.participantId
        ? -1
        : a.participantId > b.participantId
          ? 1
          : 0
  );

  const heldVolumeAttachments = new Set<string>();
  const writerOrDeleteVolumeAttachments = new Set<string>();
  for (const p of participants) {
    if (
      p.workspaceId !== attempt.workspaceId ||
      (dbGeneration !== undefined && p.dbGeneration !== dbGeneration) ||
      p.threadId !== attempt.threadId ||
      p.turnId !== attempt.turnId ||
      p.attemptId !== attempt.attemptId ||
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
         WHERE workspace_id = ? AND db_generation = ? AND sandbox_id = ? AND sandbox_incarnation = ?
           AND state <> 'disposed' AND thread_id <> ? LIMIT 1`,
        p.workspaceId,
        p.dbGeneration,
        p.sandboxId,
        sb.id,
        attempt.threadId
      ) !== undefined;
    if (p.state === 'disposed' && otherSiblingOpen) {
      continue;
    }
    if (p.state === 'disposed' && sb.state === 'stopped') {
      if (p.storageRef !== null && p.attachmentGeneration !== null) {
        heldVolumeAttachments.add(`${p.storageRef}\0${p.attachmentGeneration}`);
      }
      continue;
    }
    if (p.state === 'disposed' && sb.wholeRetirementPinned !== 1) {
      if (p.storageRef !== null && p.attachmentGeneration !== null) {
        writerOrDeleteVolumeAttachments.add(`${p.storageRef}\0${p.attachmentGeneration}`);
      }
      continue;
    }
    if (p.state !== 'disposed' && sb.state === 'stopped')
      refuse('recovery_required', 'execution-barrier.stopped-sandbox-open-member', 'load');
    sandboxes.push({
      ...sb,
      ref: boundedRef(`participant:${p.participantId}@${p.sandboxIncarnation}`),
    });
    if (p.storageRef !== null && p.attachmentGeneration !== null) {
      heldVolumeAttachments.add(`${p.storageRef}\0${p.attachmentGeneration}`);
    }
  }

  // Keep non-cleaned Backend sessions with a binding as claims when no participant row exists yet,
  // resolving to a real Sandbox occurrence or failing closed on contradictory/missing proof.
  if (participants.length === 0) {
    for (const session of host.all<{
      workspaceId: string;
      threadId: string;
      turnId: string;
      launchId: string;
      state: string;
      runtimeTargetId: string | null;
      sandboxBindingRef: string;
    }>(
      `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
              launch_id AS launchId, state, runtime_target_id AS runtimeTargetId,
              sandbox_binding_ref AS sandboxBindingRef
       FROM worker_backend_sessions
       WHERE attempt_id = ? AND state <> 'cleaned' AND sandbox_binding_ref IS NOT NULL`,
      attempt.attemptId
    )) {
      if (
        session.workspaceId !== attempt.workspaceId ||
        session.threadId !== attempt.threadId ||
        session.turnId !== attempt.turnId ||
        attempt.launchId === null ||
        session.launchId !== attempt.launchId
      )
        refuse('recovery_required', 'execution-barrier.session-scope', 'load');
      const sb = host.get<{
        id: string;
        runtimeTargetId: string;
        sandboxBindingRef: string;
        state: string;
        stopDeadlineAt: string | null;
        wholeRetirementPinned: 0 | 1;
      }>(
        `SELECT ${SANDBOX_COLUMNS} FROM sandbox_runtime_records
         WHERE sandbox_binding_ref = ?`,
        session.sandboxBindingRef
      );
      if (!sb) {
        if (session.state !== 'materializing') {
          refuse('recovery_required', 'execution-barrier.session-sandbox-missing', 'load');
        }
        unlinkedSessions.push({
          attemptId: attempt.attemptId,
          state: session.state,
          sandboxBindingRef: session.sandboxBindingRef,
          sandboxRuntimeId: null,
          sandboxStopped: false,
        });
      } else {
        if (session.runtimeTargetId !== null && sb.runtimeTargetId !== session.runtimeTargetId) {
          refuse('recovery_required', 'execution-barrier.session-target-mismatch', 'load');
        }
        if (sb.state === 'stopped') {
          unlinkedSessions.push({
            attemptId: attempt.attemptId,
            state: session.state,
            sandboxBindingRef: session.sandboxBindingRef,
            sandboxRuntimeId: sb.id,
            sandboxStopped: true,
          });
        } else {
          sandboxes.push({ ...sb, ref: boundedRef(`sandbox:${sb.id}`) });
        }
      }
    }
  }

  // Volumes linked strictly by (storage_ref, attachment_generation). Volume proves target identity;
  // matching Sandbox supplies origin_physical_epoch (never inferred from Volume or current Host).
  // Distinguish an outstanding pre-join reservation (no participant row yet) from historical
  // creator attribution on a Volume whose participant has already been disposed.
  const volumesByRef = new Map<string, AttemptVolumeClaim>();
  if (participants.length === 0 && attempt.launchId !== null) {
    for (const v of host.all<AttemptVolumeClaim>(
      `SELECT b.storage_ref AS storageRef, b.state, b.revision, b.delete_deadline_at AS deleteDeadlineAt,
              b.runtime_target_id AS runtimeTargetId, b.current_sandbox_binding_ref AS currentSandboxBindingRef
       FROM worker_storage_bindings b
       WHERE b.workspace_id = ? AND ${LIVE_VOLUME_PREDICATE}
         AND EXISTS (
           SELECT 1 FROM worker_storage_contributors c
           WHERE c.storage_ref = b.storage_ref AND c.attachment_generation = b.attachment_generation
             AND c.reservation_launch_id = ?)`,
      attempt.workspaceId,
      attempt.launchId
    )) {
      volumesByRef.set(v.storageRef, v);
    }
  }
  for (const key of heldVolumeAttachments) {
    const [storageRef, generationText] = key.split('\0');
    const attachmentGeneration = Number(generationText);
    const v = host.get<AttemptVolumeClaim>(
      `SELECT b.storage_ref AS storageRef, b.state, b.revision, b.delete_deadline_at AS deleteDeadlineAt,
              b.runtime_target_id AS runtimeTargetId, b.current_sandbox_binding_ref AS currentSandboxBindingRef
       FROM worker_storage_bindings b
       WHERE b.storage_ref = ? AND b.workspace_id = ? AND b.attachment_generation = ?
         AND ${LIVE_VOLUME_PREDICATE}`,
      storageRef!,
      attempt.workspaceId,
      attachmentGeneration
    );
    if (v) volumesByRef.set(v.storageRef, v);
  }
  for (const key of writerOrDeleteVolumeAttachments) {
    const [storageRef, generationText] = key.split('\0');
    const attachmentGeneration = Number(generationText);
    const v = host.get<AttemptVolumeClaim>(
      `SELECT b.storage_ref AS storageRef, b.state, b.revision, b.delete_deadline_at AS deleteDeadlineAt,
              b.runtime_target_id AS runtimeTargetId, b.current_sandbox_binding_ref AS currentSandboxBindingRef
       FROM worker_storage_bindings b
       WHERE b.storage_ref = ? AND b.workspace_id = ? AND b.attachment_generation = ?
         AND (b.writer_hold <> 0 OR b.state = 'purge-pending')`,
      storageRef!,
      attempt.workspaceId,
      attachmentGeneration
    );
    if (v) volumesByRef.set(v.storageRef, v);
  }
  const volumes = [...volumesByRef.values()].sort((a, b) =>
    a.storageRef < b.storageRef ? -1 : a.storageRef > b.storageRef ? 1 : 0
  );

  return { sandboxes, volumes, unlinkedSessions };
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
    const participantsByAttempt = new Map<string, ParticipantClaimRow[]>();
    if (hostTx) {
      // Single indexed read via sandbox_participants_thread_idx avoids per-attempt scans.
      for (const row of hostTx.all<ParticipantClaimRow>(
        `SELECT ${PARTICIPANT_COLUMNS} FROM sandbox_participants
         WHERE workspace_id = ? AND db_generation = ? AND thread_id = ?`,
        input.workspaceId,
        input.dbGeneration,
        input.threadId
      )) {
        if (row.state !== 'disposed' && !attemptIds.has(row.attemptId)) {
          refuse('recovery_required', 'execution-barrier.orphan-participant', 'load');
        }
        const list = participantsByAttempt.get(row.attemptId);
        if (list) list.push(row);
        else participantsByAttempt.set(row.attemptId, [row]);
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
        const claims = heldClaimsOfAttempt(
          hostTx,
          attempt,
          input.dbGeneration,
          participantsByAttempt.get(attempt.attemptId) ?? []
        );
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

        for (const session of claims.unlinkedSessions) {
          hasLiveWork = true;
          hasHeldClaims = true;
          if (input.mode === 'whole-deployment-restore') {
            refuse(
              'recovery_required',
              session.sandboxStopped
                ? 'execution-barrier.uncleaned-session-stopped-sandbox'
                : 'execution-barrier.session-sandbox-missing',
              'load'
            );
          }
          waiting = true;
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
