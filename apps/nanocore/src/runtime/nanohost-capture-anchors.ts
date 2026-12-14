import { readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { NanoHostCaptureGateInput } from '../storage/control-store-worker-protocol.js';
import type { OpeningGeneration } from '../storage/core-write-lifecycle.js';
import type { AdmittedNanoHostOwnerV2 } from '../storage/core-write-ports.js';
import type { AsyncReadResult } from '../storage/core-write-reads.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
} from '../storage/core-write-time.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import { requireStoredNanoHostPhysicalEpoch } from './nanohost-runtime-target.js';
import {
  readNanoHostOriginalPlacementForSandbox,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import type { VerifiedWorkspaceCapture } from './workspace-reconciliation-read.js';

const DEFAULT_CAPTURE_GATE_TIMEOUT_MS = 10_000;

/**
 * Off-Main bounded WAL snapshot read for the destructive capture gate (A4, W6).
 * Preserves the `!resident && !hint => { state: 'value', value: [] }` invariant without waiting behind writes.
 */
export async function readNanoHostCaptureGateAsync(
  v2: AdmittedNanoHostOwnerV2,
  input: NanoHostCaptureGateInput,
  options?: {
    readonly deadline?: AbsoluteMonotonicDeadline;
    readonly signal?: AbortSignal;
  }
): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>> {
  return v2.client.reader.readCaptureGate(
    {
      commandClass: 'read',
      databaseKey: v2.nanoHostOpening.databaseKey,
      expectedOpeningGeneration: v2.nanoHostOpening.openingGeneration as OpeningGeneration,
      input,
      deadline: options?.deadline ?? deadlineFromTimeoutMs(DEFAULT_CAPTURE_GATE_TIMEOUT_MS),
    },
    options?.signal
  );
}

/** Native identity projection; optional historical backend metadata is read after capture presence. */
type NanoHostCaptureAnchorHint = Pick<
  WorkerBackendSessionRecord,
  | 'attemptId'
  | 'workspaceId'
  | 'packageSnapshotId'
  | 'backendSessionId'
  | 'runtimeTargetId'
  | 'originPhysicalEpoch'
  | 'launchId'
  | 'sandboxBindingRef'
>;

/** Joins original backend identities to one current physical Sandbox lifetime without opening a Workspace. */
export function readNanoHostWorkspaceCaptureAnchors(
  owner: { readonly sqlite: Database.Database },
  sandboxBindingRef: string
): NanoHostCaptureAnchorHint[] {
  const anchors = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, attempt_id AS attemptId,
      workspace_id AS workspaceId, package_snapshot_id AS packageSnapshotId,
      backend_session_id AS backendSessionId, runtime_target_id AS runtimeTargetId,
      origin_physical_epoch AS originPhysicalEpoch, launch_id AS launchId,
      sandbox_binding_ref AS sandboxBindingRef FROM worker_backend_sessions ORDER BY attempt_id`)
    .all() as Array<NanoHostCaptureAnchorHint & { schemaVersion: unknown }>;
  for (const anchor of anchors) {
    readRetainedV1(anchor, () => anchor);
    requireStoredNanoHostPhysicalEpoch(anchor.originPhysicalEpoch);
    if (
      Object.entries(anchor).some(
        ([key, value]) => key !== 'schemaVersion' && (typeof value !== 'string' || !value)
      )
    )
      throw new Error('Workspace capture backend identity is invalid.');
  }
  // Binding aliases may name many attempts. They must all name the same physical scope.
  const [hint, ...otherHints] = anchors.filter(
    (anchor) => anchor.sandboxBindingRef === sandboxBindingRef
  );
  const hintIncarnation = hint && nanoHostIncarnationIdFromBackendSessionId(hint.backendSessionId);
  if (
    otherHints.some(
      (anchor) =>
        anchor.runtimeTargetId !== hint!.runtimeTargetId ||
        anchor.originPhysicalEpoch !== hint!.originPhysicalEpoch ||
        anchor.workspaceId !== hint!.workspaceId ||
        nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) !== hintIncarnation
    )
  )
    throw new Error('Workspace capture has conflicting original physical scope.');
  const residents = owner.sqlite
    .prepare(`SELECT sandbox_runtime_id AS id,
      sandbox_binding_ref AS binding, runtime_target_id AS target,
      origin_physical_epoch AS epoch
      FROM sandbox_runtime_records WHERE sandbox_binding_ref=?
        OR (runtime_target_id=? AND origin_physical_epoch=?)`)
    .all(
      sandboxBindingRef,
      hint?.runtimeTargetId ?? null,
      hint?.originPhysicalEpoch ?? null
    ) as Array<{
    id: string;
    binding: string;
    target: string;
    epoch: string;
  }>;
  const resident = residents.find(
    (row) => row.binding === sandboxBindingRef || row.id === hintIncarnation
  );
  if (!resident && !hint) return [];
  if (
    resident &&
    hint &&
    (resident.id !== hintIncarnation ||
      resident.target !== hint.runtimeTargetId ||
      resident.epoch !== hint.originPhysicalEpoch)
  )
    throw new Error('Workspace capture resident differs from its retained physical scope.');
  const target = resident?.target ?? hint!.runtimeTargetId;
  const epoch = resident?.epoch ?? hint!.originPhysicalEpoch;
  const incarnationId = resident?.id ?? hintIncarnation!;
  const placement = readNanoHostOriginalPlacementForSandbox(owner, {
    sandboxBindingRef: resident?.binding ?? sandboxBindingRef,
    runtimeTargetId: target,
    originPhysicalEpoch: epoch,
    incarnationId,
  });
  // Closed warm members still own their original capture proofs. A live binding is not a filter.
  return anchors.filter(
    (anchor) =>
      anchor.runtimeTargetId === target &&
      anchor.originPhysicalEpoch === epoch &&
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) === incarnationId &&
      (!placement || anchor.workspaceId === placement.workspaceId)
  );
}
