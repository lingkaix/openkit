import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  type NanoHostOriginalSandboxBinding,
  readNanoHostOriginalSandboxBinding,
} from '../runtime/nanohost-original-placement.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import {
  getHeldWorkerStorageParticipant,
  getWorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  acceptWorkspaceCapture,
  type RawWorkspaceCapture,
  readRawWorkspaceCapture,
  WorkspaceCaptureRecoveryRequired,
} from '../runtime/workspace-snapshot-chain.js';
import { readProduct } from './control-store-product-records.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import type {
  ControlWorkspaceCapture,
  ControlWorkspaceCaptureResult,
} from './workspace-capture-codecs.js';
import {
  ControlWorkspaceCaptureResultSchema,
  WorkspaceCaptureAnchorSchema,
} from './workspace-capture-codecs.js';
import { AgentSessionRecordSchema } from './workspace-file-records.js';
import {
  completeWorkspaceCaptureRecovery,
  recordWorkspaceCaptureRecovery,
} from './workspace-reconciliation-records.js';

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
  proof: { readonly core: CoreDb; readonly native: CoreDb['sqlite'] } | undefined,
  placement: NanoHostOriginalSandboxBinding
): void {
  const session = AgentSessionRecordSchema.parse(
    readProduct(
      db.sqlite,
      { kind: 'workspace', workspaceId: db.workspaceId },
      'agent-session',
      input.identity.agentSessionId
    )?.record
  );
  const original = session.retainedStorage;
  if (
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
  const hold = getWorkerStorageBinding(
    { sqlite: proof.native },
    { storageRef: placement.placement.storageRef }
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
    !getHeldWorkerStorageParticipant({ sqlite: proof.native }, hold, {
      ...anchor,
      workSlotRef: input.identity.workSlot,
    }) ||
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
  const original =
    proof &&
    readNanoHostOriginalSandboxBinding(
      { sqlite: proof.native },
      {
        storageRef: input.identity.storageRef,
        workSlotRef: input.identity.workSlot,
        attachmentGeneration: input.identity.attachmentGeneration,
      }
    );
  const anchor = input.action === 'accept' ? input.idleAnchor : input.anchor;
  const backend =
    anchor && proof && getWorkerBackendSession({ sqlite: proof.native }, anchor.attemptId);
  if (
    !original ||
    original.sandboxId !== input.identity.sandboxId ||
    !original.contributors.some(
      (contributor) =>
        contributor.workspaceId === input.identity.workspaceId &&
        contributor.threadId === input.identity.threadId &&
        contributor.workSlotRef === input.identity.workSlot &&
        contributor.attachmentGeneration === input.identity.attachmentGeneration
    ) ||
    (anchor &&
      (!backend ||
        !isDeepStrictEqual(WorkspaceCaptureAnchorSchema.strip().parse(backend), anchor) ||
        original.retirementTarget.runtimeTargetId !== backend.runtimeTargetId ||
        original.retirementTarget.deploymentId !== backend.deploymentId ||
        original.retirementTarget.originHostEpochId !== backend.originPhysicalEpoch))
  )
    throw new WorkspaceCaptureRecoveryRequired(
      'Workspace capture original placement is unavailable or changed.'
    );
  if (input.action === 'claim') {
    requireIdleCaptureAttachment(db, input, proof, original);
    return ControlWorkspaceCaptureResultSchema.parse({
      kind: 'recovery',
      record: recordWorkspaceCaptureRecovery(db, input.anchor, input.identity, null),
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
