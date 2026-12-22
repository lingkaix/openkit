import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentCredentialDeclaration } from '@openkit/config-schema';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import { currentSchedulerAdmissionWorkspaceAuthority } from '../policy/worker-lineage-authorizer.js';
import {
  type CoreSchedulerQueueEntry,
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
  schedulerAdmissionInputHash,
} from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import type { ExecutionBackendCorrelation } from './execution-backend.js';
import {
  SchedulerExecutionAttemptSchema as AttemptSchema,
  type SandboxTurnAdmission,
  SandboxTurnAdmissionSchema,
  SchedulerPreparationClaimSchema,
  type SchedulerRetirementSelection,
  SchedulerRetirementSelectionSchema,
} from './execution-step-journal.js';

export { type SandboxTurnAdmission, SandboxTurnAdmissionSchema };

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

const NANO_HOST_STARTUP_BUDGET_MS = 1_500_000;
/** Default NanoHost worker heartbeat window before liveness expires. */
export const NANO_HOST_HEARTBEAT_BUDGET_MS = 30_000;

/** Preparation and submission share the first attempt clock across writer queue waits. */
export function nanoHostStartupDeadline(attempt: { readonly createdAt: string }): string {
  return new Date(Date.parse(attempt.createdAt) + NANO_HOST_STARTUP_BUDGET_MS).toISOString();
}

/** The production execution authority budget, fixed once at native submission. */
export const EXECUTION_ATTEMPT_BUDGET_MS = 7_200_000;

/** Neither external adapter has qualified input processing or a fence for this release. */
const heldExternalBackends = new Set(['openai-agents', 'e2b', 'e2b-mock']);

function requireQualifiedSchedulerBackend(backendId: string): void {
  if (heldExternalBackends.has(backendId))
    throw new ExecutionAttemptRefusal('Execution backend effects are unavailable.');
}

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

/** Reads at most the requested attempt-ID prefix inside the caller's Core snapshot. */
export function* readSchedulerExecutionAttemptPrefix(
  coreDb: CoreDb,
  limit: number
): Generator<() => SchedulerExecutionAttemptRecord, void, undefined> {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError('Attempt prefix requires a finite nonnegative row limit.');
  if (!coreDb.sqlite.inTransaction)
    throw new ExecutionAttemptRefusal('Attempt prefix requires its Core snapshot.');
  const rows = coreDb.sqlite
    .prepare(`${attemptSelect} ORDER BY attempt.attempt_id LIMIT ?`)
    .iterate(limit);
  for (const row of rows) yield () => decodeAttempt(coreDb, row);
}

/** Reads the exact released predecessor of the sole next attempt for this admission. */
export function readReleasedSandboxRefusalPredecessor(
  db: CoreDb,
  entry: Pick<CoreSchedulerQueueEntry, 'queueEntryId' | 'workspaceId' | 'threadId' | 'turnId'>,
  successorAttemptId?: string
): SchedulerExecutionAttemptRecord | null {
  const attempts = listSchedulerExecutionAttemptsForTurn(db, entry);
  const predecessor = attempts.find(
    (attempt) =>
      attempt.queueEntryId === entry.queueEntryId &&
      attempt.phase === 'closed' &&
      attempt.terminalCause === 'sandbox-release-refusal' &&
      attempt.deadline === null &&
      attempt.fenceRef?.startsWith('sandbox-release-refusal:') &&
      attempt.inputRef !== null &&
      attempt.bindingRef !== null &&
      attempt.launchId !== null
  );
  if (!predecessor) return null;
  const later = attempts.slice(attempts.indexOf(predecessor) + 1);
  if (
    successorAttemptId === undefined
      ? later.length !== 0
      : later.length !== 1 ||
        later[0]?.attemptId !== successorAttemptId ||
        later[0].queueEntryId !== entry.queueEntryId
  )
    return null;
  return predecessor;
}

/** Lists exact Turn attempts in creation order; closed history cannot grant new authority. */
export function listSchedulerExecutionAttemptsForTurn(
  coreDb: CoreDb,
  input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): SchedulerExecutionAttemptRecord[] {
  return coreDb.sqlite
    .transaction(() => {
      const result: SchedulerExecutionAttemptRecord[] = [];
      for (const page of readSchedulerExecutionAttemptPagesForTurn(coreDb, input))
        result.push(...page);
      return result;
    })
    .deferred();
}

/** Reads the exact Turn's complete attempts in bounded creation-rowid pages through the same decoder. */
export function* readSchedulerExecutionAttemptPagesForTurn(
  coreDb: CoreDb,
  input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): Generator<readonly SchedulerExecutionAttemptRecord[], void, void> {
  let after: string | undefined;
  for (;;) {
    const rows = coreDb.sqlite
      .prepare(
        `${attemptSelect.replace('SELECT ', 'SELECT CAST(attempt.rowid AS TEXT) AS pageRowid, ')}
        WHERE attempt.workspace_id = ? AND attempt.thread_id = ? AND attempt.turn_id = ?
          ${after === undefined ? '' : 'AND attempt.rowid > ?'}
        ORDER BY attempt.rowid LIMIT 128`
      )
      .all(
        input.workspaceId,
        input.threadId,
        input.turnId,
        ...(after === undefined ? [] : [after])
      ) as Array<{ pageRowid: string } & Record<string, unknown>>;
    if (!rows.length) return;
    const page = rows.map(({ pageRowid: _pageRowid, ...row }) => decodeAttempt(coreDb, row));
    after = rows.at(-1)!.pageRowid;
    yield page;
  }
}

/** Lists every retained owner of one Turn id so exclusion checks cannot hide conflicting scope. */
export function listSchedulerExecutionAttemptsByTurnId(
  coreDb: CoreDb,
  turnId: string
): SchedulerExecutionAttemptRecord[] {
  return coreDb.sqlite
    .prepare(`${attemptSelect} WHERE attempt.turn_id = ? ORDER BY attempt.rowid`)
    .all(turnId)
    .map((row) => decodeAttempt(coreDb, row));
}

/** Closed busy refusals contain no execution and cannot compete with the later original-Turn attempt. */
export function isSchedulerExecutionBusyRefusal(attempt: SchedulerExecutionAttemptRecord): boolean {
  return (
    attempt.phase === 'closed' &&
    attempt.disposition === 'not_accepted' &&
    attempt.operationId === null &&
    attempt.terminalCause === 'backend-busy'
  );
}

/** Enumerates held exclusion for the existing restart and maintenance owner. */
export function listOpenSchedulerExecutionAttempts(
  coreDb: CoreDb
): SchedulerExecutionAttemptRecord[] {
  return coreDb.sqlite
    .prepare(`${attemptSelect} WHERE attempt.phase <> 'closed' ORDER BY attempt.rowid`)
    .all()
    .map((row) => decodeAttempt(coreDb, row));
}

/** Secret-free preview or launch package facts bound into a B09 retirement selection. */
export interface RetirementSelectionPackageInput {
  readonly snapshotId: string;
  readonly scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
  };
  readonly agent: { readonly agentId: string };
  readonly backend: { readonly requiredCapabilities: readonly string[] };
  readonly credentials: { readonly declarations: readonly AgentEnvironmentCredentialDeclaration[] };
  readonly extensions: Readonly<Record<string, unknown>>;
}

/** Builds the closed secret-free B09 selection from the admitted queue entry and resolved package. */
export function buildSchedulerRetirementSelection(
  entry: Pick<CoreSchedulerQueueEntry, 'queueEntryId' | 'inputHash'>,
  pkg: RetirementSelectionPackageInput,
  storageChoice:
    | { readonly kind: 'fresh' }
    | {
        readonly kind: 'selected';
        readonly storageRef: string;
        readonly expectedRevision: number;
        readonly reuseWorkSlotRef?: string | undefined;
      }
    | null = null,
  harnessLoginReferenceId: string | null = null
): SchedulerRetirementSelection {
  const workSlotRef = (
    pkg.extensions.openkit as { workerStorage?: { workSlotRef?: string } } | undefined
  )?.workerStorage?.workSlotRef;
  const normalizedStorageChoice: SchedulerRetirementSelection['storageChoice'] =
    storageChoice === null
      ? null
      : storageChoice.kind === 'fresh'
        ? { kind: 'fresh' }
        : {
            kind: 'selected',
            storageRef: storageChoice.storageRef,
            expectedRevision: storageChoice.expectedRevision,
            ...(storageChoice.reuseWorkSlotRef === undefined
              ? {}
              : { reuseWorkSlotRef: storageChoice.reuseWorkSlotRef }),
          };
  return SchedulerRetirementSelectionSchema.parse({
    version: 1,
    queueEntryId: entry.queueEntryId,
    admissionHash: entry.inputHash,
    workspaceId: pkg.scope.workspaceId,
    threadId: pkg.scope.threadId,
    turnId: pkg.scope.turnId,
    launchId: pkg.scope.launchId,
    packageSnapshotId: pkg.snapshotId,
    agentId: pkg.agent.agentId,
    workSlotRef,
    storageChoice: normalizedStorageChoice,
    credentialDeclarations: [...pkg.credentials.declarations],
    capabilityIds: [...pkg.backend.requiredCapabilities],
    harnessLoginReferenceId,
  });
}

/** Reads the durable B09 retirement selection retained on the attempt's finalized setup step. */
export function readSchedulerRetirementSelection(
  coreDb: CoreDb,
  attemptId: string
): SchedulerRetirementSelection | null {
  const row = coreDb.sqlite
    .prepare(
      `SELECT json_extract(invocation_json, '$.carriage.retirementSelection') AS selection
       FROM control_execution_steps
       WHERE execution_id = ? AND state = 'completed'
         AND json_extract(control_json, '$.kind') = 'resolve-setup'
       ORDER BY ordinal DESC LIMIT 1`
    )
    .get(`scheduler-lifecycle:${attemptId}`) as { selection: string | null } | undefined;
  if (!row?.selection) return null;
  return SchedulerRetirementSelectionSchema.parse(JSON.parse(row.selection));
}

/** Loads the attempt, original admission entry and retained B09 selection in one M4 read. */
export function readSchedulerRetirementSelectionContext(coreDb: CoreDb, attemptId: string) {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  const entry = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
  const selection = readSchedulerRetirementSelection(coreDb, attemptId);
  return { attempt, entry, selection };
}

/** Compares the actual launch package once against the retained B09 selection before materialization. */
export function assertLaunchPackageMatchesRetirementSelection(
  coreDb: CoreDb,
  attemptId: string,
  pkg: RetirementSelectionPackageInput,
  storageChoice: SchedulerRetirementSelection['storageChoice'] = null,
  harnessLoginReferenceId: string | null = null
): void {
  const selection = readSchedulerRetirementSelection(coreDb, attemptId);
  if (!selection) return;
  const workSlotRef = (
    pkg.extensions.openkit as { workerStorage?: { workSlotRef?: string } } | undefined
  )?.workerStorage?.workSlotRef;
  const storageMatches =
    selection.storageChoice === null
      ? storageChoice === null
      : storageChoice !== null &&
        selection.storageChoice.kind === storageChoice.kind &&
        (selection.storageChoice.kind === 'fresh' ||
          (storageChoice.kind === 'selected' &&
            selection.storageChoice.storageRef === storageChoice.storageRef &&
            selection.storageChoice.reuseWorkSlotRef === storageChoice.reuseWorkSlotRef &&
            (storageChoice.expectedRevision === selection.storageChoice.expectedRevision ||
              storageChoice.expectedRevision === selection.storageChoice.expectedRevision + 1)));
  if (
    selection.workspaceId !== pkg.scope.workspaceId ||
    selection.threadId !== pkg.scope.threadId ||
    selection.turnId !== pkg.scope.turnId ||
    selection.launchId !== pkg.scope.launchId ||
    selection.packageSnapshotId !== pkg.snapshotId ||
    selection.agentId !== pkg.agent.agentId ||
    selection.workSlotRef !== workSlotRef ||
    !storageMatches ||
    !isDeepStrictEqual(selection.credentialDeclarations, [...pkg.credentials.declarations]) ||
    (selection.capabilityIds !== undefined &&
      !isDeepStrictEqual(selection.capabilityIds, [...pkg.backend.requiredCapabilities])) ||
    (selection.harnessLoginReferenceId !== undefined &&
      selection.harnessLoginReferenceId !== harnessLoginReferenceId)
  ) {
    throw new ExecutionAttemptRefusal(
      'Launch package contradicts its retained B09 retirement selection.'
    );
  }
}

/** Returns the original operation identity for inspection, cancellation, or release without replay. */
export function schedulerExecutionCorrelation(
  attempt: SchedulerExecutionAttemptRecord
): ExecutionBackendCorrelation {
  requireQualifiedSchedulerBackend(attempt.backendId);
  if (!attempt.operationId)
    throw new ExecutionAttemptRefusal('Attempt has no outstanding operation identity.');
  return {
    attemptId: attempt.attemptId,
    backendId: attempt.backendId,
    bindingRef: attempt.bindingRef,
    inputRef: attempt.inputRef,
    operationId: attempt.operationId,
  };
}
