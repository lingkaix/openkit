import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  canonicalJsonText,
  compareCodeUnits,
  isEntityId,
  SandboxParticipantFrozenCensusKeySchema,
  SandboxPhysicalStopResultSchema,
} from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type { WorkspaceDb } from '../storage/db.js';
import { readDurableOriginalCommitByKey } from '../storage/lifecycle-commit-p03.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  applyControlExecutionJournal,
  type ControlExecutionJournalInput,
  encodeExecutionJournalValue,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import type { ExecutionJournalIntent, ExecutionStepRef } from './execution-step-journal.js';
import type { CreateReceiptOutcome } from './nanohost-create-receipt.js';
import { nanoHostSandboxIdFromBackendSessionId } from './nanohost-effect-identity.js';
import type { NanoHostSealedInspectionSlot } from './nanohost-harness-records.js';
import { getWorkerBackendSession } from './worker-backend-session-records.js';
import {
  getWorkerStorageBinding,
  type WorkerStorageBinding,
} from './worker-storage-binding-records.js';

type CreateOccurrence = NonNullable<ReturnType<typeof readCreateOccurrence>>;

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
    fenceRef: digest,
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

function consumptionIntent(
  original: ExecutionJournalIntent,
  outcome: CreateReceiptOutcome
): ExecutionJournalIntent {
  return {
    ...original,
    stepId: randomUUID(),
    parentStepId: null,
    parent: null,
    inspectedStep: { execution: original.execution.ref, stepId: original.stepId },
    control: {
      ...original.control,
      kind: 'consume-receipt',
      target: null,
      invocationId: randomUUID(),
      inputRefs: [outcome.outcomeDigest],
      outputRefs: [],
      authorityRefs: original.control.authorityRefs.slice(0, 3),
      fingerprint: createConsumptionFingerprint(
        original.control.fingerprint,
        outcome.outcomeDigest,
        outcome.kind
      ),
      deadlineUnixNano: null,
    },
    span: {
      ...original.span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: original.execution.span.spanId,
      startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      name: 'worker.consume-receipt',
      links: [
        {
          traceId: original.span.traceId,
          spanId: original.span.spanId,
          flags: original.span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    },
  };
}

export function prepareCreateJournalConsumption(
  workspace: WorkspaceDb,
  create: CreateOccurrence,
  outcome: CreateReceiptOutcome
) {
  const { ref } = create.original;
  const original = readRetainedExecutionJournalIntent(workspace, ref);
  const invocation = readExecutionJournalInvocation(workspace, ref);
  const existing = readConsumption(workspace, original);
  const state: 'completed' | 'failed' = outcome.kind === 'created' ? 'completed' : 'failed';
  if (
    readExecutionJournalRoot(workspace, ref.execution).phase === 'closed' &&
    !readCreateSettlementDecision(workspace, invocation)
  )
    throw new Error('NanoHost Create journal closed without this receipt.');
  const consume = existing
    ? readRetainedExecutionJournalIntent(workspace, existing.ref)
    : consumptionIntent(original, outcome);
  if (
    existing &&
    (existing.carriage.requestId !== create.requestId ||
      existing.control.attemptId !== create.original.control.attemptId ||
      existing.control.inputRefs[0] !== outcome.outcomeDigest ||
      existing.control.fingerprint !==
        createConsumptionFingerprint(
          original.control.fingerprint,
          outcome.outcomeDigest,
          outcome.kind
        ) ||
      (existing.state !== 'intent' &&
        (existing.state !== 'completed' ||
          existing.control.outputRefs[0] !== outcome.outcomeDigest)))
  )
    throw new Error('NanoHost Create receipt contradicts the retained disposition.');
  return { original, invocation, existing, consume, state };
}

export function createStorageReceiptMatches(
  binding: WorkerStorageBinding,
  sandboxId: string,
  outcome: CreateReceiptOutcome
): boolean {
  const priorAvailable =
    outcome.kind === 'effect_failed' && outcome.storageEvidence.kind === 'prior_available';
  const storage = {
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration - Number(priorAvailable),
    layoutDigest: binding.layoutDigest,
    scopeDigest: binding.scopeDigest,
    targets: binding.targets
      .map(({ active, initialized, target, volumeRef }) => ({
        target,
        volumeRef,
        initialized: initialized || (!priorAvailable && active),
      }))
      .sort((left, right) => compareCodeUnits(left.target, right.target)),
  };
  const candidate =
    outcome.kind === 'created'
      ? { sandboxId, state: 'created', storage }
      : {
          failureCode: 'effect_failed',
          storageEvidence:
            priorAvailable || outcome.storageEvidence.kind === 'detached_available'
              ? { kind: outcome.storageEvidence.kind, storage }
              : outcome.storageEvidence,
        };
  return (
    Number.isSafeInteger(storage.attachmentGeneration) &&
    outcome.outcomeDigest === commandInputHash(candidate) &&
    (!priorAvailable ||
      (binding.attachmentGeneration > 1 && binding.targets.every(({ initialized }) => initialized)))
  );
}

/** Consumes one exact Create on the admitted Workspace journal worker, before Core or Native writes. */
export function retainOriginalCreateInWorkspace(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  workspaceGeneration: number | null,
  native: Database.Database,
  verifyIntent: Parameters<typeof applyControlExecutionJournal>[2],
  input: Extract<ControlExecutionJournalInput, { kind: 'retain-original-create' }>
): string {
  const originalRow = readDurableOriginalCommitByKey(native, `create:${input.requestId}`);
  const retained =
    originalRow &&
    (JSON.parse(originalRow.intentJson) as {
      attemptId?: string;
      originPhysicalEpoch?: string;
      sandboxRuntimeId?: string;
      sandboxBindingRef?: string;
      runtimeTargetId?: string;
      storageRef?: string;
      attachmentGeneration?: number;
    });
  const create = readCreateOccurrence(workspace, attempt);
  const anchor = getWorkerBackendSession({ sqlite: native }, attempt.attemptId);
  const placement = anchor?.originalPlacement;
  if (
    !create ||
    !anchor ||
    !placement ||
    originalRow?.requestId !== input.requestId ||
    originalRow.ownerModule !== 'Execution' ||
    originalRow.objectName !== 'Sandbox' ||
    originalRow.committedState !== 'Allocating' ||
    retained?.attemptId !== attempt.attemptId ||
    attempt.workspaceId !== workspace.workspaceId ||
    attempt.turnId !== input.turnId ||
    attempt.backendId !== 'nanohost' ||
    attempt.operationId !== input.requestId ||
    create.requestId !== input.requestId ||
    create.identityId !== input.target.identityId ||
    create.targetId !== input.target.targetId ||
    anchor.workspaceId !== attempt.workspaceId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.agentSessionId !== attempt.agentSessionId ||
    anchor.packageSnapshotId !== create.packageSnapshotId ||
    anchor.deploymentId !== input.target.deploymentId ||
    anchor.runtimeTargetId !== input.target.targetId ||
    anchor.originPhysicalEpoch !== create.originPhysicalEpoch ||
    retained.originPhysicalEpoch !== create.originPhysicalEpoch ||
    retained.sandboxBindingRef !== anchor.sandboxBindingRef ||
    retained.sandboxRuntimeId !== placement.incarnationId ||
    retained.runtimeTargetId !== input.target.targetId ||
    retained.storageRef !== create.storageRef ||
    retained.attachmentGeneration !== create.generation ||
    workspaceGeneration === null ||
    placement.dbGeneration !== workspaceGeneration ||
    placement.hostId !== input.target.identityId ||
    placement.targetId !== input.target.targetId ||
    placement.originalEpoch !== create.originPhysicalEpoch ||
    placement.sandboxId !== nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId) ||
    placement.attachment.kind !== 'attached' ||
    placement.attachment.storageRef !== create.storageRef ||
    placement.attachment.attachmentGeneration !== create.generation
  )
    throw new Error('NanoHost Create receipt has no exact original placement.');
  const sandboxId = nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId);
  const binding = getWorkerStorageBinding({ sqlite: native }, { storageRef: create.storageRef });
  if (
    !binding ||
    binding.attachmentGeneration !== create.generation ||
    binding.currentSandboxBindingRef !== anchor.sandboxBindingRef ||
    binding.runtimeTargetId !== anchor.runtimeTargetId ||
    binding.deploymentId !== anchor.deploymentId ||
    binding.workspaceId !== anchor.workspaceId ||
    binding.currentAgentSessionId !== anchor.agentSessionId ||
    binding.currentThreadId !== anchor.threadId ||
    !createStorageReceiptMatches(binding, sandboxId, input.outcome)
  )
    throw new Error('NanoHost Create receipt contradicts its original Volume.');
  const { original, invocation, existing, consume, state } = prepareCreateJournalConsumption(
    workspace,
    create,
    input.outcome
  );
  const outputRefs = [input.outcome.outcomeDigest];
  const settle = (
    intent: ExecutionJournalIntent,
    result: 'completed' | 'failed',
    followup?: ExecutionJournalIntent
  ) => {
    const root = readExecutionJournalRoot(workspace, intent.execution.ref);
    const now = BigInt(Date.now()) * 1_000_000n;
    applyControlExecutionJournal(
      workspace,
      {
        kind: 'settle',
        inputJson: encodeExecutionJournalValue({
          ref: { execution: root.ref, stepId: intent.stepId },
          expectedExecutionRevision: root.revision,
          state: result,
          outputRefs,
          span: {
            ...intent.span,
            endTimeUnixNano:
              now < intent.span.startTimeUnixNano ? intent.span.startTimeUnixNano : now,
            status: { code: result === 'completed' ? 'OK' : 'ERROR' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
        }),
        ...(followup ? { consumeIntentJson: encodeExecutionJournalValue(followup) } : {}),
      },
      verifyIntent
    );
  };
  if (invocation.state === 'intent') {
    settle(original, state, consume);
  } else if (invocation.state === 'unknown' && invocation.control.outputRefs.length === 0) {
    if (!existing)
      applyControlExecutionJournal(
        workspace,
        { kind: 'intent', inputJson: encodeExecutionJournalValue(consume) },
        verifyIntent
      );
  } else if (invocation.state !== state || invocation.control.outputRefs[0] !== outputRefs[0]) {
    throw new Error('NanoHost Create result contradicts its original journal entry.');
  }
  if (existing?.state !== 'completed') settle(consume, 'completed');
  if (
    readCreateSettlementDecision(
      workspace,
      readExecutionJournalInvocation(workspace, invocation.ref)
    ) !== input.outcome.kind
  )
    throw new Error('NanoHost Create consumption could not be read back.');
  const { requestId, originPhysicalEpoch, storageRef, generation, connectionGeneration } = create;
  return JSON.stringify({
    anchor,
    sandboxId,
    create: { requestId, originPhysicalEpoch, storageRef, generation, connectionGeneration },
  });
}
