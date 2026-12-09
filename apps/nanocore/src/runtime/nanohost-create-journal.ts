import { isDeepStrictEqual } from 'node:util';
import {
  canonicalJsonText,
  isEntityId,
  SandboxParticipantFrozenCensusKeySchema,
  SandboxPhysicalStopResultSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type { WorkspaceDb } from '../storage/db.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readRetainedExecutionJournalIntent,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import type { ExecutionJournalIntent, ExecutionStepRef } from './execution-step-journal.js';
import type { NanoHostSealedInspectionSlot } from './nanohost-harness-records.js';

function readCreateJournalEntry(workspace: WorkspaceDb, attempt: SchedulerExecutionAttemptRecord) {
  const rows = workspace.sqlite
    .prepare(`
    SELECT e.id AS executionId, s.step_id AS stepId, s.ordinal AS ordinal
    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
    WHERE e.work_id=? AND e.definition_version=?
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.control_json,'$.kind')='materialize'
      AND json_extract(s.invocation_json,'$.carriage.operation')='sandbox.create'
    LIMIT 2
  `)
    .all(attempt.turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attempt.attemptId) as {
    executionId: string;
    stepId: string;
    ordinal: number;
  }[];
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error('NanoHost Create occurrence is ambiguous.');
  const { executionId, stepId, ordinal } = rows[0]!;
  const ref = {
    execution: {
      owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId },
      executionId,
    },
    stepId,
  };
  return { original: readExecutionJournalInvocation(workspace, ref), ordinal };
}

/** Retained attached original Q selected by the Workspace journal owner. */
export function readCreateOccurrence(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const entry = readCreateJournalEntry(workspace, attempt);
  if (!entry) return null;
  const { original, ordinal } = entry;
  const [
    turnId,
    packageSnapshotId,
    storageRef,
    generation,
    identityId,
    connectionGeneration,
    originPhysicalEpoch,
  ] = original.control.inputRefs;
  const requestId = original.carriage.requestId;
  const targetId = original.control.target?.targetId;
  if (
    original.control.inputRefs.length !== 7 ||
    turnId !== attempt.turnId ||
    original.control.workId !== attempt.turnId ||
    original.carriage.bindingRef !== attempt.bindingRef ||
    original.control.target?.allocationRef !== attempt.bindingRef ||
    original.control.target?.backendKind !== 'nanohost' ||
    !targetId ||
    !packageSnapshotId ||
    !storageRef ||
    !identityId ||
    !originPhysicalEpoch ||
    !isEntityId('hepoch', originPhysicalEpoch) ||
    !connectionGeneration ||
    !Number.isSafeInteger(Number(connectionGeneration)) ||
    !generation ||
    !/^[1-9][0-9]*$/.test(generation) ||
    !Number.isSafeInteger(Number(generation)) ||
    !requestId ||
    !/^[0-9a-f]{64}$/.test(requestId) ||
    original.control.operationId !== requestId
  )
    throw new Error('NanoHost Create occurrence lost its original identity.');
  return {
    original,
    ordinal,
    requestId,
    targetId,
    packageSnapshotId,
    storageRef,
    generation: Number(generation),
    identityId,
    connectionGeneration: Number(connectionGeneration),
    originPhysicalEpoch,
  };
}

/** Reads the creator's Create and the exact releasing Turn's effect leaves without acquiring write authority. */
export function readOriginalNanoHostEffectCensus(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  creator: SchedulerExecutionAttemptRecord = attempt
) {
  return workspace.sqlite
    .transaction(() => {
      const create = readCreateOccurrence(workspace, creator);
      if (!create || creator.workspaceId !== attempt.workspaceId) return null;
      const rows = workspace.sqlite
        .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
      FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
      WHERE e.work_id=? AND e.definition_version=?
        AND json_extract(s.control_json, '$.attemptId') = ?
        AND json_extract(s.control_json, '$.kind') <> 'consume-receipt'
        AND json_extract(s.invocation_json, '$.carriage.requestId') IS NOT NULL
      ORDER BY s.ordinal`)
        .all(attempt.turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attempt.attemptId) as {
        executionId: string;
        stepId: string;
      }[];
      if (new Set(rows.map((row) => row.executionId)).size !== 1) return null;
      const leaves = rows.map(({ executionId, stepId }) => {
        const ref = {
          execution: {
            owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId },
            executionId,
          },
          stepId,
        };
        const original = readExecutionJournalInvocation(workspace, ref);
        const consumption = readConsumption(
          workspace,
          readRetainedExecutionJournalIntent(workspace, ref)
        );
        return { original, consumption };
      });
      return { create, leaves };
    })
    .deferred();
}

interface OriginalPlacement {
  readonly originalCreatorAttemptId: string;
  readonly originalPlacementRef: string;
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly targetId: string;
  readonly hostId: string;
  readonly originalEpoch: string;
  readonly attachment:
    | { readonly kind: 'compute-only' }
    | {
        readonly kind: 'attached';
        readonly storageRef: string;
        readonly attachmentGeneration: number;
      };
}

/** Joins original Workspace Create Q to the Compute reservation; absence here is not non-send proof. */
export function readCreateOrReservationOccurrence<Placement extends OriginalPlacement>(
  workspace: WorkspaceDb,
  workspaceDbGeneration: number,
  attempt: SchedulerExecutionAttemptRecord,
  placement: Placement
) {
  if (
    placement.workspaceId !== workspace.workspaceId ||
    placement.workspaceId !== attempt.workspaceId ||
    placement.dbGeneration !== workspaceDbGeneration ||
    placement.originalCreatorAttemptId !== attempt.attemptId
  )
    throw new Error('Original Sandbox placement has foreign Workspace or creator lineage.');
  const entry = readCreateJournalEntry(workspace, attempt);
  if (!entry)
    return {
      placement,
      originalCreateOrReservationRef: placement.originalPlacementRef,
      create: null,
    };
  const { original, ordinal } = entry;
  const attachment = placement.attachment;
  const refs = original.control.inputRefs;
  const authorityOffset = attachment.kind === 'attached' ? 4 : 2;
  const [identityId, connectionGeneration, originPhysicalEpoch] = refs.slice(authorityOffset);
  const requestId = original.carriage.requestId;
  if (
    refs.length !== authorityOffset + 3 ||
    refs[0] !== attempt.turnId ||
    refs[1] !== attempt.inputRef ||
    (attachment.kind === 'attached' &&
      (refs[2] !== attachment.storageRef || refs[3] !== String(attachment.attachmentGeneration))) ||
    original.control.workId !== attempt.turnId ||
    original.carriage.bindingRef !== attempt.bindingRef ||
    original.control.target?.allocationRef !== attempt.bindingRef ||
    original.control.target?.backendKind !== 'nanohost' ||
    original.control.target?.targetId !== placement.targetId ||
    identityId !== placement.hostId ||
    originPhysicalEpoch !== placement.originalEpoch ||
    !connectionGeneration ||
    !/^[1-9][0-9]*$/.test(connectionGeneration) ||
    !Number.isSafeInteger(Number(connectionGeneration)) ||
    !requestId ||
    !/^[0-9a-f]{64}$/.test(requestId) ||
    original.control.operationId !== requestId
  )
    throw new Error('NanoHost Create occurrence conflicts with its original placement.');
  return {
    placement,
    originalCreateOrReservationRef: requestId,
    create: { original, ordinal, requestId },
  };
}

/** Reads at most one linked Create receipt consumption and rejects ambiguous ownership. */
export function readConsumption(workspace: WorkspaceDb, original: ExecutionJournalIntent) {
  const rows = workspace.sqlite
    .prepare(`
    SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND inspected_execution_id=? AND inspected_step_id=?
      AND json_extract(control_json,'$.kind')='consume-receipt' LIMIT 2
  `)
    .all(
      original.execution.ref.executionId,
      original.execution.ref.executionId,
      original.stepId
    ) as { stepId: string }[];
  if (rows.length > 1) throw new Error('NanoHost Create receipt consumption is ambiguous.');
  return rows[0]
    ? readExecutionJournalInvocation(workspace, {
        execution: original.execution.ref,
        stepId: rows[0].stepId,
      })
    : null;
}

/** Commits the closed Create disposition in its existing linked consumption fingerprint. */
export function createConsumptionFingerprint(
  childFingerprint: string,
  outcomeDigest: string,
  kind: 'created' | 'effect_failed'
): string {
  return commandInputHash({ child: childFingerprint, result: outcomeDigest, outcome: kind });
}

/** Verifies a settled Create disposition from its immutable original and exact linked receipt. */
export function readCreateSettlementDecision(
  workspace: WorkspaceDb,
  occurrence: ReturnType<typeof readExecutionJournalInvocation>
): 'created' | 'effect_failed' | null {
  const original = readRetainedExecutionJournalIntent(workspace, occurrence.ref);
  const consumed = readConsumption(workspace, original);
  const [digest] = consumed?.control.inputRefs ?? [];
  const kind =
    digest &&
    (['created', 'effect_failed'] as const).find(
      (candidate) =>
        consumed?.control.fingerprint ===
        createConsumptionFingerprint(occurrence.control.fingerprint, digest, candidate)
    );
  if (
    consumed?.state !== 'completed' ||
    !digest ||
    !/^sha256:[0-9a-f]{64}$/.test(digest) ||
    (kind !== 'created' && kind !== 'effect_failed') ||
    consumed.control.inputRefs.length !== 1 ||
    consumed.control.outputRefs.length !== 1 ||
    consumed.control.outputRefs[0] !== digest ||
    consumed.carriage.requestId !== occurrence.carriage.requestId ||
    consumed.control.operationId !== occurrence.control.operationId ||
    consumed.control.attemptId !== occurrence.control.attemptId ||
    (occurrence.state === 'unknown'
      ? occurrence.control.outputRefs.length !== 0
      : occurrence.state !== (kind === 'created' ? 'completed' : 'failed') ||
        occurrence.control.outputRefs.length !== 1 ||
        occurrence.control.outputRefs[0] !== digest)
  )
    return null;
  return kind;
}

export const nanoHostRetirementProofOperation = 'worker.inspect-original-stop';
const text = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const committedStop = SandboxPhysicalStopResultSchema.refine(
  (
    value
  ): value is Extract<z.output<typeof SandboxPhysicalStopResultSchema>, { state: 'deleted' }> =>
    value.state === 'deleted' &&
    value.writerObservation !== undefined &&
    (value.proofKind === 'exact'
      ? value.originPhysicalEpoch === value.observingPhysicalEpoch
      : value.originPhysicalEpoch !== value.observingPhysicalEpoch)
);
const claimRef = z.strictObject({
  participantId: text,
  originalLaunchRef: text,
  sandboxIncarnation: text,
  dbGeneration: z.number().int().positive().safe(),
});
/** Roster pinned by the Native owner, independent from the original physical Stop. */
const RetirementMembershipSchema = SandboxParticipantFrozenCensusKeySchema.pick({
  membershipRevision: true,
  originalMemberSet: true,
});

/** Retains the original creator and Stop, plus the frozen roster for new covers. */
export const NanoHostRetirementProofSchema = z
  .strictObject({
    attemptId: text,
    createRequestId: text,
    placementDigest: digest,
    fenceRef: z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/),
    claim: claimRef,
    membership: RetirementMembershipSchema.optional(),
    stop: committedStop,
    observer: z.strictObject({
      targetId: text,
      identityId: text,
      deploymentId: text,
      connectionGeneration: z.number().int().positive().safe(),
    }),
  })
  .refine(
    ({ fenceRef, stop }) => stop.proofKind !== 'exact' || fenceRef.startsWith('sha256:'),
    'Exact Stop fenceRef must carry the sha256 digest prefix.'
  )
  .refine(
    ({ claim, membership }) =>
      membership === undefined ||
      (membership.originalMemberSet.includes(claim.participantId) &&
        membership.originalMemberSet.length === membership.membershipRevision &&
        membership.originalMemberSet.every(
          (id, index, members) => index === 0 || members[index - 1]! < id
        )),
    'Frozen membership must name the original creator and every contributor in canonical order.'
  );
export type NanoHostRetirementProof = z.output<typeof NanoHostRetirementProofSchema>;

export function readOriginalNanoHostReleaseSubject(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const rows = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
    WHERE e.work_id=? AND e.definition_version=?
      AND json_extract(s.control_json,'$.kind')='release'
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.invocation_json,'$.carriage.operation')='worker.release'
    LIMIT 2`)
    .all(attempt.turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attempt.attemptId) as {
    executionId: string;
    stepId: string;
  }[];
  if (rows.length !== 1) return null;
  const { executionId, stepId } = rows[0]!;
  const create = readCreateOccurrence(workspace, attempt);
  const ref = {
    execution: {
      owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId },
      executionId,
    },
    stepId,
  };
  const release = readRetainedExecutionJournalIntent(workspace, ref);
  if (release.carriage.bindingRef !== attempt.bindingRef) return null;
  return { ref, release, create };
}

export function nanoHostRetirementProofRef(release: ExecutionStepRef): ExecutionStepRef {
  return { execution: release.execution, stepId: `s5-stop:${commandInputHash(release).slice(7)}` };
}

/** Reads one local proof under the original owner-scoped release; this is never a command intent. */
export function readOriginalNanoHostRetirementProof(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord
) {
  const subject = readOriginalNanoHostReleaseSubject(workspace, attempt);
  if (!subject) return null;
  const ref = nanoHostRetirementProofRef(subject.ref);
  const exists = workspace.sqlite
    .prepare(`SELECT 1 FROM control_execution_steps
    WHERE execution_id=? AND step_id=?`)
    .get(ref.execution.executionId, ref.stepId);
  if (!exists) return null;
  const intent = readRetainedExecutionJournalIntent(workspace, ref);
  const invocation = readExecutionJournalInvocation(workspace, ref);
  const { control, carriage } = intent;
  const proof = NanoHostRetirementProofSchema.parse(JSON.parse(control.inputRefs[0] ?? 'null'));
  const fingerprint = commandInputHash(proof);
  if (
    control.kind !== 'inspect-cleanup' ||
    control.attemptId !== attempt.attemptId ||
    control.fingerprint !== fingerprint ||
    control.inputRefs.length !== 1 ||
    control.operationId !== null ||
    control.deadlineUnixNano !== null ||
    !isDeepStrictEqual(carriage, {
      operation: nanoHostRetirementProofOperation,
      requestId: ref.stepId,
      sequence: null,
      bindingRef: attempt.bindingRef,
    }) ||
    !isDeepStrictEqual(intent.inspectedStep, subject.ref) ||
    intent.parent !== null ||
    proof.attemptId !== attempt.attemptId ||
    (subject.create !== null && proof.createRequestId !== subject.create.requestId) ||
    (invocation.state === 'completed'
      ? !isDeepStrictEqual(control.outputRefs, [fingerprint])
      : invocation.state !== 'intent' || control.outputRefs.length !== 0)
  )
    throw new Error('NanoHost original release has conflicting retained Stop proof.');
  return { retirementRef: subject.ref, ref, proof, intent, state: invocation.state };
}

/** Only the exact queued inspection can end with this no-send disposition. */
export function readOriginalNanoHostInspectionNoSend(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  slot: NanoHostSealedInspectionSlot
) {
  const retained = readOriginalNanoHostRetirementProof(workspace, attempt);
  if (retained?.state !== 'completed' || retained.proof.fenceRef !== attempt.fenceRef) return null;
  const execution = retained.retirementRef.execution;
  const rows = workspace.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
    AND json_extract(invocation_json,'$.carriage.operation')='session.inspect'
    AND json_extract(invocation_json,'$.carriage.requestId')=?
    AND json_extract(invocation_json,'$.carriage.sequence')=?
    AND json_extract(invocation_json,'$.carriage.bindingRef')=? LIMIT 2`)
    .all(
      execution.executionId,
      attempt.attemptId,
      slot.operationId,
      slot.sequence,
      slot.bindingRef
    ) as { stepId: string }[];
  if (rows.length !== 1) return null;
  const childRef = { execution, stepId: rows[0]!.stepId };
  const child = readExecutionJournalInvocation(workspace, childRef);
  const parent = child.parent;
  if (
    child.control.kind !== 'inspect-session' ||
    child.control.operationId !== slot.operationId ||
    !parent ||
    !isDeepStrictEqual(parent.ref.execution, execution)
  )
    return null;
  const wait = readExecutionJournalInvocation(workspace, parent.ref);
  if (
    wait.control.kind !== 'inspect-session' ||
    wait.control.attemptId !== attempt.attemptId ||
    wait.carriage.operation !== 'worker.session.inspect.wait' ||
    wait.carriage.sequence !== null ||
    wait.carriage.bindingRef !== slot.bindingRef ||
    wait.parent !== null
  )
    return null;
  const childIntent = readRetainedExecutionJournalIntent(workspace, childRef);
  if (readConsumption(workspace, childIntent)) return null;
  const childCount = workspace.sqlite
    .prepare(`SELECT COUNT(*) FROM control_execution_steps
    WHERE execution_id=? AND parent_step_id=?`)
    .pluck()
    .get(execution.executionId, wait.ref.stepId);
  if (childCount !== 1) return null;
  const noSendRef = `worker.no-send/v1:${canonicalJsonText({
    retirementRef: retained.retirementRef,
    fenceRef: retained.proof.fenceRef,
    slot,
    child: childRef,
    wait: wait.ref,
  })}`;
  if (
    ![child, wait].every((step) =>
      step.state === 'intent'
        ? step.control.outputRefs.length === 0
        : step.state === 'cancelled' && isDeepStrictEqual(step.control.outputRefs, [noSendRef])
    )
  )
    return null;
  return {
    noSendRef,
    child,
    childIntent,
    wait,
    waitIntent: readRetainedExecutionJournalIntent(workspace, wait.ref),
  };
}
