import type Database from 'better-sqlite3';
import { z } from 'zod';
import { nanoHostSandboxId } from './nanohost-capture-anchors.js';
import {
  nanoHostSandboxIdFromBackendSessionId,
  requireNanoHostOpaqueIdentity as requireIdentity,
} from './nanohost-effect-identity.js';
import {
  readRetainedNanoHostWorkerRouteBinding,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  type WorkerStorageContributor,
  type WorkerStoragePlacementRecord,
} from './worker-storage-binding-records.js';

/** Original Sandbox metadata for retained operations, not current readiness or release authority. */
export interface NanoHostOriginalSandboxBinding {
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxId: string;
  readonly placement: WorkerStoragePlacementRecord;
  readonly retirementTarget: {
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly originHostEpochId: string;
  };
  /** Append-only Thread slots for this original writer generation, not current attachment fields. */
  readonly contributors: readonly WorkerStorageContributor[];
}

/**
 * Resolves a retained storage binding through the A4 claim, including after reopen.
 * @param owner Admitted NanoHost reader that owns original placement and storage records.
 * @param key Retained storage, Thread slot and writer generation. A carriage binding cannot select placement.
 * @returns Original placement, historical Thread slots and retirement target; null means no exact binding.
 * @throws When original claim or storage lineage is invalid; absence never proves physical release.
 */
export function readNanoHostOriginalSandboxBinding(
  owner: { readonly sqlite: Database.Database },
  key: {
    readonly storageRef: string;
    readonly workSlotRef: string;
    readonly attachmentGeneration: number;
  }
): NanoHostOriginalSandboxBinding | null {
  const storageRef = requireIdentity(key.storageRef, 'original storage');
  const generation = z.number().int().positive().safe().parse(key.attachmentGeneration);
  const workSlotRef = requireIdentity(key.workSlotRef, 'original Thread slot');
  const rows = owner.sqlite
    .prepare(`SELECT sandbox_runtime_id AS sandboxRuntimeId,
      sandbox_binding_ref AS sandboxBindingRef,
      sandbox_integration_binding_ref AS sandboxIntegrationBindingRef
      FROM sandbox_runtime_records
      WHERE storage_ref = ? AND writer_generation = ?
      LIMIT 2`)
    .all(storageRef, generation) as Array<{
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
  }>;
  if (rows.length > 1) throw new Error('Original Sandbox binding is ambiguous.');
  const row = rows[0];
  if (!row) return null;
  const placement = getWorkerStoragePlacement(owner, { sandboxRuntimeId: row.sandboxRuntimeId });
  const storage = placement && getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
  if (!placement || !storage || storage.runtimeTargetId !== placement.runtimeTargetId)
    throw new Error('Original Sandbox storage lineage is unavailable.');
  requireIdentity(row.sandboxBindingRef, 'original Sandbox binding');
  requireIdentity(row.sandboxIntegrationBindingRef, 'original Sandbox Integration binding');
  const contributors = storage.contributors.filter(
    (contributor) => contributor.attachmentGeneration === placement.writerGeneration
  );
  if (contributors.length === 0) throw new Error('Original Sandbox Thread slots are unavailable.');
  if (!contributors.some((contributor) => contributor.workSlotRef === workSlotRef)) return null;
  return {
    sandboxBindingRef: row.sandboxBindingRef,
    sandboxIntegrationBindingRef: row.sandboxIntegrationBindingRef,
    sandboxId: storage.sandboxId,
    placement,
    retirementTarget: {
      runtimeTargetId: placement.runtimeTargetId,
      deploymentId: storage.deploymentId,
      originHostEpochId: placement.originHostEpochId,
    },
    contributors,
  };
}

/** Resolves a retained backend attempt through its AgentSession's original Volume participant, not its Turn binding. */
export function readOriginalNanoHostPlacementForAttempt(
  owner: { readonly sqlite: Database.Database },
  session: WorkerBackendSessionRecord,
  mode: 'held' | 'retained'
): NanoHostOriginalSandboxBinding | null {
  const create = getWorkerStoragePlacement(owner, { createAttemptId: session.attemptId });
  const route = readRetainedNanoHostWorkerRouteBinding(owner, session.attemptId);
  const current = owner.sqlite
    .prepare(`SELECT b.workspace_id AS workspaceId, b.thread_id AS threadId,
      b.schema_version AS sessionVersion, h.schema_version AS harnessVersion,
      h.sandbox_runtime_id AS sandboxRuntimeId
      FROM agent_session_runtime_bindings b
      LEFT JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE b.agent_session_id = ? AND (b.lifecycle_state NOT IN ('closed', 'failed') OR
        (s.sandbox_runtime_id IS NOT NULL AND s.release_proof_ref IS NULL))`)
    .get(session.agentSessionId) as
    | {
        workspaceId: string;
        threadId: string;
        sessionVersion: number;
        harnessVersion: number | null;
        sandboxRuntimeId: string | null;
      }
    | undefined;
  const routed =
    route &&
    (owner.sqlite
      .prepare(
        'SELECT sandbox_runtime_id AS sandboxRuntimeId, schema_version AS version FROM harness_instance_records WHERE harness_instance_id = ?'
      )
      .get(route.harnessInstanceId) as
      | { sandboxRuntimeId: string; version: number }
      | undefined
      | null);
  const rows = owner.sqlite
    .prepare(`SELECT p.storage_ref AS storageRef, p.attachment_generation AS attachmentGeneration,
      s.sandbox_runtime_id AS sandboxRuntimeId, s.sandbox_compatibility_key AS compatibility
      FROM worker_storage_participants p JOIN sandbox_runtime_records s
        ON s.storage_ref = p.storage_ref AND s.writer_generation = p.attachment_generation
      WHERE p.agent_session_id = ? AND p.workspace_id = ? AND p.thread_id = ?
        AND s.runtime_target_id = ? AND s.origin_host_epoch_id = ?
        AND (? IS NULL OR s.sandbox_runtime_id = ?) LIMIT 2`)
    .all(
      session.agentSessionId,
      session.workspaceId,
      session.threadId,
      session.runtimeTargetId,
      session.originPhysicalEpoch,
      create?.sandboxRuntimeId ?? null,
      create?.sandboxRuntimeId ?? null
    ) as Array<{
    storageRef: string;
    attachmentGeneration: number;
    sandboxRuntimeId: string;
    compatibility: string;
  }>;
  if (!create && !current && !route && rows.length === 0) {
    // A missing join is historical absence only when no other retained lineage survives.
    const participant = owner.sqlite
      .prepare('SELECT 1 FROM worker_storage_participants WHERE agent_session_id = ? LIMIT 1')
      .get(session.agentSessionId);
    if (!participant) return null;
  }
  if (rows.length !== 1)
    throw new Error('Original NanoHost placement has no unique AgentSession participant.');
  const row = rows[0]!;
  const participant = getWorkerStorageParticipant(owner, {
    ...row,
    agentSessionId: session.agentSessionId,
  });
  const original = participant && readNanoHostOriginalSandboxBinding(owner, participant);
  if (
    !original ||
    participant.workspaceId !== session.workspaceId ||
    participant.threadId !== session.threadId ||
    original.placement.sandboxRuntimeId !== row.sandboxRuntimeId ||
    original.retirementTarget.runtimeTargetId !== session.runtimeTargetId ||
    original.retirementTarget.deploymentId !== session.deploymentId ||
    original.retirementTarget.originHostEpochId !== session.originPhysicalEpoch ||
    (current !== undefined &&
      (current.sessionVersion !== 1 ||
        current.harnessVersion !== 1 ||
        current.workspaceId !== session.workspaceId ||
        current.threadId !== session.threadId ||
        current.sandboxRuntimeId !== row.sandboxRuntimeId)) ||
    (route !== null &&
      (routed?.version !== 1 || routed.sandboxRuntimeId !== row.sandboxRuntimeId)) ||
    (!create &&
      nanoHostSandboxId(row.compatibility) !==
        nanoHostSandboxIdFromBackendSessionId(session.backendSessionId))
  )
    throw new Error('Original NanoHost placement disagrees with its backend lineage.');
  if (
    mode === 'held' &&
    (participant.releaseProofRef !== null || original.placement.releaseProofRef !== null)
  )
    return null;
  return original;
}

/** Reads the exact provider address even after the participant or original placement was released. */
export function readOriginalNanoHostDeleteAddress(
  owner: { readonly sqlite: Database.Database },
  session: WorkerBackendSessionRecord
): string | null {
  const original = readOriginalNanoHostPlacementForAttempt(owner, session, 'retained');
  if (!original) return null;
  if (original.placement.providerNativeId === null)
    throw new Error('Original NanoHost delete placement has no bound provider identity.');
  return original.placement.providerAddress;
}
