import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import { currentSchedulerAdmissionWorkspaceAuthority } from '../policy/worker-lineage-authorizer.js';
import {
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
  schedulerAdmissionInputHash,
} from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import {
  SchedulerExecutionAttemptSchema as AttemptSchema,
  SandboxTurnAdmissionSchema,
  SchedulerPreparationClaimSchema,
} from './execution-step-journal.js';

export { SandboxTurnAdmissionSchema };

/** Raised when a scheduler execution attempt transition violates its owning invariant. */
export class ExecutionAttemptRefusal extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = 'ExecutionAttemptRefusal';
  }
}

/** The production execution authority budget, fixed once at native submission. */
export const EXECUTION_ATTEMPT_BUDGET_MS = 7_200_000;

/** Generic durable attempt projection deliberately excludes NanoHost proof fields. */
export type SchedulerExecutionAttemptRecord = z.infer<typeof AttemptSchema>;

const attemptSelect = `SELECT attempt.schema_version AS schemaVersion, attempt.attempt_id AS attemptId,
  attempt.queue_entry_id AS queueEntryId, admission.backend_id AS backendId,
  attempt.workspace_id AS workspaceId, attempt.thread_id AS threadId, attempt.turn_id AS turnId,
  attempt.launch_id AS launchId, attempt.input_ref AS inputRef,
  attempt.binding_ref AS bindingRef, attempt.phase, attempt.disposition,
  attempt.operation_id AS operationId, attempt.deadline, attempt.terminal_cause AS terminalCause,
  attempt.created_at AS createdAt,
  json_extract(claim.invocation_json, '$.carriage.schedulerPreparation') AS claim,
  (SELECT json_extract(step.span_json, '$.endTimeUnixNano')
     FROM control_execution_steps AS step
     WHERE step.execution_id = claim.execution_id AND step.state = 'completed'
     ORDER BY step.ordinal DESC LIMIT 1) AS lifecycleClock,
  (SELECT substr(ref.value, 9)
     FROM control_execution_steps AS step, json_each(step.control_json, '$.outputRefs') AS ref
     WHERE step.execution_id = claim.execution_id AND step.state = 'completed'
       AND json_extract(step.control_json, '$.kind') IN ('observe', 'cancel')
       AND ref.value GLOB 'outcome:*' ORDER BY step.ordinal LIMIT 1) AS outcomeRef,
  (SELECT substr(ref.value, 7)
     FROM control_execution_steps AS step, json_each(step.control_json, '$.outputRefs') AS ref
     WHERE step.execution_id = claim.execution_id AND step.state = 'completed'
       AND json_extract(step.control_json, '$.kind') IN ('observe', 'release')
       AND (attempt.phase <> 'closed' OR json_extract(step.control_json, '$.kind') = 'release')
       AND json_extract(step.control_json, '$.operationId') IS attempt.operation_id
       AND ref.value GLOB 'fence:*' ORDER BY step.ordinal LIMIT 1) AS fenceRef
  FROM scheduler_execution_attempts AS attempt LEFT JOIN scheduler_admission_entries AS admission
    ON admission.queue_entry_id = attempt.queue_entry_id AND admission.workspace_id = attempt.workspace_id
    AND admission.thread_id = attempt.thread_id AND admission.turn_id = attempt.turn_id
    AND admission.schema_version = ${writeRetainedV1({}).schemaVersion}
  LEFT JOIN control_executions AS lifecycle ON lifecycle.id = 'scheduler-lifecycle:' || attempt.attempt_id
    AND lifecycle.schema_version = 1 AND lifecycle.work_id = attempt.turn_id
    AND lifecycle.definition_version = 'core-scheduler-lifecycle/v1'
    AND lifecycle.input_fingerprint = admission.input_hash
  LEFT JOIN control_execution_steps AS claim ON claim.execution_id = lifecycle.id
    AND claim.step_id = 'claim' AND claim.state = 'completed'
    AND json_extract(claim.control_json, '$.attemptId') = attempt.attempt_id`;

const projectionRow = z.looseObject({
  queueEntryId: z.string(),
  workspaceId: z.string(),
  threadId: z.string(),
  turnId: z.string(),
  backendId: z.string(),
  lifecycleClock: z.string().regex(/^\d+$/),
  claim: z.string(),
});

const projectionAdmissionKey = projectionRow.pick({ queueEntryId: true });

function decodeAttempt(coreDb: CoreDb, row: unknown): SchedulerExecutionAttemptRecord {
  return readRetainedV1(row, (value) => {
    const { queueEntryId } = projectionAdmissionKey.parse(value);
    const admission = requireSchedulerAdmissionEntry(coreDb, queueEntryId);
    const fields = projectionRow.parse(value);
    const claim = SchedulerPreparationClaimSchema.parse(JSON.parse(fields.claim));
    if (
      claim.queueEntryId !== admission.queueEntryId ||
      claim.admissionHash !== admission.inputHash ||
      claim.admissionHash !== schedulerAdmissionInputHash(admission) ||
      claim.inputId !== admission.inputRef.inputId ||
      claim.inputDigest !== admission.inputRef.digest ||
      fields.workspaceId !== admission.workspaceId ||
      fields.threadId !== admission.threadId ||
      fields.turnId !== admission.turnId ||
      fields.backendId !== admission.backendId ||
      (claim.credential && claim.credential.agentId !== admission.requestedAgentId)
    )
      throw new ExecutionAttemptRefusal('Attempt preparation has no exact original claim.');
    return AttemptSchema.parse({
      ...fields,
      updatedAt: new Date(Number(BigInt(fields.lifecycleClock) / 1_000_000n)).toISOString(),
      preparationInputJson: JSON.stringify({
        admission: { ...admission, status: 'queued', denialReason: null },
        ...(claim.credential
          ? {
              manifest: {
                id: claim.credential.agentId,
                sandbox: { credentialDeclarations: [claim.credential.declaration] },
              },
            }
          : {}),
      }),
    });
  });
}

/** Loads exact current authority and refuses unknown core values rather than guessing a phase. */
export function requireSchedulerExecutionAttempt(
  coreDb: CoreDb,
  attemptId: string,
  authority?: 'runtime.launch'
): SchedulerExecutionAttemptRecord {
  const attempt = decodeAttempt(
    coreDb,
    coreDb.sqlite.prepare(`${attemptSelect} WHERE attempt.attempt_id = ?`).get(attemptId)
  );
  if (authority) {
    const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, attemptId);
    if (
      attempt.phase !== 'open' ||
      attempt.terminalCause !== null ||
      admission.status !== 'admitted' ||
      !currentSchedulerAdmissionWorkspaceAuthority(coreDb, admission, authority, true)
    )
      throw new ExecutionAttemptRefusal('Scheduler attempt no longer has launch authority.');
  }
  return attempt;
}
