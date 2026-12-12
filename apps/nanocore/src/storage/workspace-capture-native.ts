import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
} from '../runtime/worker-backend-session-records.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-binding-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  acceptWorkspaceCapture,
  type RawWorkspaceCapture,
  readRawWorkspaceCapture,
  WorkspaceCaptureRecoveryRequired,
} from '../runtime/workspace-snapshot-chain.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import { readOriginalTurnRun } from './turn-launch-records.js';
import type {
  ControlWorkspaceCapture,
  ControlWorkspaceCaptureResult,
} from './workspace-capture-codecs.js';
import {
  ControlWorkspaceCaptureResultSchema,
  WorkspaceCaptureAnchorSchema,
} from './workspace-capture-codecs.js';
import {
  completeWorkspaceCaptureRecovery,
  recordWorkspaceCaptureRecovery,
} from './workspace-reconciliation-records.js';

/** Reads the pinned source bytes of a pre-cut capture, including a warm member's creator. */
export function readRetainedCaptureSandboxId(
  native: CoreDb['sqlite'],
  member: Parameters<typeof readNanoHostCreatorForSession>[1]
): string {
  const placement =
    member.originalPlacement ??
    readNanoHostCreatorForSession({ sqlite: native }, member)?.originalPlacement;
  if (!placement)
    throw new WorkspaceCaptureRecoveryRequired(
      'Workspace capture lacks its original Sandbox placement.'
    );
  return placement.sandboxId;
}

/** Reads only the original identity-derived immutable source after admitted predecessors, before SQL. */
export async function prepareWorkspaceCapture(
  db: WorkspaceDb,
  input: ControlWorkspaceCapture,
  reserve: (files: { readonly path: string; readonly publicationBytes: number }[]) => Promise<void>
): Promise<RawWorkspaceCapture | null> {
  if (!('source' in input) || input.source === null) return null;
  const original = await readRawWorkspaceCapture(db.dataRoot, input.identity);
  if (
    !original ||
    !isDeepStrictEqual({ identity: original.identity, result: original.result }, input.source)
  )
    throw new Error('Workspace capture source changed before publication.');
  if (input.action === 'accept') {
    // The original source is already durable. SQLite can allocate both database and WAL copies;
    // the existing shared WAL forecast still covers ordinary metadata and page overhead.
    await reserve([{ path: db.sqlite.name, publicationBytes: original.candidate.length * 2 }]);
  }
  return original;
}

/** Rechecks the original positive attachment in the owning SQL section, never a Main allow boolean. */
function requireIdleCaptureAttachment(
  db: WorkspaceDb,
  input: Extract<ControlWorkspaceCapture, { action: 'claim' }>,
  proof: { readonly core: CoreDb; readonly native: CoreDb['sqlite'] } | undefined
): void {
  const { launch } = readOriginalTurnRun(
    db.sqlite,
    db.workspaceId,
    input.identity.threadId,
    input.identity.turnId,
    input.anchor.attemptId
  );
  const original = launch.retainedStorage;
  if (
    launch.launchId !== input.identity.agentSessionId ||
    launch.packageSnapshotId !== input.identity.packageSnapshotId ||
    !original ||
    original.storageRef !== input.identity.storageRef ||
    original.workSlotRef !== input.identity.workSlot
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture lacks its original attachment generation.'
    );
  const anchor = proof && getWorkerBackendSession({ sqlite: proof.native }, input.anchor.attemptId);
  if (
    !proof ||
    !anchor ||
    !isDeepStrictEqual(WorkspaceCaptureAnchorSchema.strip().parse(anchor), input.anchor)
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture lacks its original attachment generation.'
    );
  const attempt = requireSchedulerExecutionAttempt(proof.core, anchor.attemptId);
  const target = getNanoHostRuntimeTarget({ sqlite: proof.native }, anchor.runtimeTargetId);
  // The live binding authorizes capture, but never selects the physical writer.
  const creator = readNanoHostCreatorForSession({ sqlite: proof.native }, anchor);
  const placement = creator?.originalPlacement;
  const liveMember =
    placement &&
    drizzle(proof.native).get(sql`SELECT 1 FROM harness_handles b
       JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
       WHERE b.agent_session_id=${anchor.agentSessionId} AND b.workspace_id=${anchor.workspaceId} AND b.thread_id=${anchor.threadId} AND h.sandbox_runtime_id=${placement.incarnationId}`);
  if (
    !creator ||
    !placement ||
    !liveMember ||
    placement.incarnationId !== input.identity.sandboxId ||
    placement.attachment.kind !== 'attached' ||
    placement.attachment.storageRef !== input.identity.storageRef ||
    placement.attachment.attachmentGeneration !== input.identity.attachmentGeneration
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture lacks its original attachment generation.'
    );
  const hold = getWorkerStorageBindingForSandbox(
    { sqlite: proof.native },
    { sandboxBindingRef: creator.sandboxBindingRef }
  );
  if (
    attempt.phase !== 'closed' ||
    attempt.inputRef !== anchor.packageSnapshotId ||
    attempt.bindingRef !== anchor.sandboxBindingRef ||
    attempt.agentSessionId !== anchor.agentSessionId ||
    target?.deploymentId !== anchor.deploymentId ||
    target.physicalEpoch !== anchor.originPhysicalEpoch ||
    !target.ready ||
    hold?.state !== 'attached' ||
    hold.storageRef !== input.identity.storageRef ||
    hold.scopeDigest !== input.identity.scopeDigest ||
    hold.workspaceId !== db.workspaceId ||
    hold.runtimeTargetId !== anchor.runtimeTargetId ||
    hold.deploymentId !== anchor.deploymentId ||
    // The physical writer remains attached under its creator. A warm member captures only its admitted slot.
    hold.currentAgentSessionId !== creator.agentSessionId ||
    hold.currentThreadId !== creator.threadId ||
    !hold.currentWorkSlotRef ||
    (creator.attemptId === anchor.attemptId &&
      hold.currentWorkSlotRef !== input.identity.workSlot) ||
    hold.attachmentGeneration !== input.identity.attachmentGeneration ||
    !hold.contributors.some(
      (contributor) =>
        contributor.threadId === anchor.threadId &&
        contributor.workSlotRef === input.identity.workSlot &&
        contributor.attachmentGeneration === hold.attachmentGeneration
    )
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture lacks its original attachment generation.'
    );
  if (input.successorAttemptId !== undefined) {
    const successor = requireSchedulerExecutionAttempt(proof.core, input.successorAttemptId);
    if (
      successor.phase !== 'open' ||
      successor.disposition !== 'not_accepted' ||
      successor.operationId !== null ||
      successor.deadline !== null
    )
      throw new WorkspaceCaptureRecoveryRequired(
        'Idle capture successor admission is unavailable.'
      );
  }
  if (
    listWorkspaceReconciliationRecords(db, input.identity.workspaceId).some(
      (record) => record.id === `wrr_capture_${input.identity.collectionId}`
    )
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture already has its original continuation.'
    );
}

/** Executes each original stage, including capture and optional completion as one unchanged tuple. */
export function applyWorkspaceCaptureInDb(
  db: WorkspaceDb,
  input: ControlWorkspaceCapture,
  source: RawWorkspaceCapture | null,
  proof?: { readonly core: CoreDb; readonly native: CoreDb['sqlite'] }
): ControlWorkspaceCaptureResult {
  if (input.identity.workspaceId !== db.workspaceId)
    throw new Error('Workspace capture recovery source or owner conflicts.');
  if (
    'source' in input &&
    ((input.source === null) !== (source === null) ||
      (source &&
        !isDeepStrictEqual({ identity: source.identity, result: source.result }, input.source)))
  )
    throw new Error('Workspace capture source changed before publication.');
  if (input.action === 'claim') {
    requireIdleCaptureAttachment(db, input, proof);
    return ControlWorkspaceCaptureResultSchema.parse({
      kind: 'recovery',
      record: recordWorkspaceCaptureRecovery(
        db,
        input.anchor,
        input.identity,
        null,
        input.successorAttemptId
      ),
    });
  }
  if (input.action === 'recover')
    return ControlWorkspaceCaptureResultSchema.parse({
      kind: 'recovery',
      record: recordWorkspaceCaptureRecovery(db, input.anchor, input.identity, source),
    });
  if (input.action === 'complete')
    return ControlWorkspaceCaptureResultSchema.parse({
      kind: 'recovery',
      record: completeWorkspaceCaptureRecovery(db, input.anchor, input.identity, source),
    });
  if (
    input.idleAnchor &&
    !listWorkspaceReconciliationRecords(db, input.identity.workspaceId).some(
      (record) =>
        record.id === `wrr_capture_${input.identity.collectionId}` &&
        record.stateAfter === 'requires-human'
    )
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Idle capture disposition changed during collection.'
    );
  const receipt = acceptWorkspaceCapture(
    db,
    input.identity,
    input.result,
    source?.candidate ?? null,
    source ?? undefined
  );
  if (input.idleAnchor)
    completeWorkspaceCaptureRecovery(db, input.idleAnchor, input.identity, source);
  return ControlWorkspaceCaptureResultSchema.parse({
    kind: 'receipt',
    receipt: {
      ...receipt,
      candidate: receipt.candidate
        ? {
            byteLength: receipt.candidate.length,
            sha256: `sha256:${createHash('sha256').update(receipt.candidate).digest('hex')}`,
          }
        : null,
    },
  });
}
