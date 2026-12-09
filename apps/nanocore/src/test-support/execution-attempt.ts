import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  readSchedulerRetirementSelection,
  recordSchedulerExecutionOperation,
} from '../runtime/execution-attempt-records.js';
import {
  type AdmittedNanoHostHarnessTurnLifecycle,
  acknowledgeNanoHostHarnessResult,
  type PreparedNanoHostHarnessOperation,
  type PrepareNanoHostHarnessOperationInput,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
} from '../runtime/nanohost-harness.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { type CoreDb, openWorkspaceDb } from '../storage/db.js';
import { readAdmittedTestNanoHost } from './admitted-nanohost.js';

/**
 * Records the Core-owned preparation tuple for tests below the dispatcher.
 * The caller supplies an already-authorized admission and establishes any Native evidence separately.
 * @param coreDb Database owning the exact admission and attempt.
 * @param input Explicit product correlation and optional already-submitted operation.
 * @returns The prepared or submitted attempt, with no fabricated backend acceptance.
 */
export function recordTestExecutionAttempt(
  coreDb: CoreDb,
  input: {
    readonly entry: CoreSchedulerQueueEntry;
    readonly attemptId: string;
    readonly agentSessionId: string;
    readonly inputRef: string;
    readonly bindingRef: string;
    /** Retained by callers that use the same fixture input to prepare Native placement. */
    readonly sessionCompatibilityKey?: string;
    readonly retirementSelection?: Parameters<
      typeof finalizeSchedulerExecutionAttemptInput
    >[1]['retirementSelection'];
    readonly now: () => string;
    readonly operationId?: string;
  }
) {
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry: input.entry,
    attemptId: input.attemptId,
    preparationInput: { admission: input.entry },
    now: input.now,
  });
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId: attempt.attemptId,
    agentSessionId: input.agentSessionId,
    now: input.now,
  });
  const prepared = finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId: attempt.attemptId,
    inputRef: input.inputRef,
    bindingRef: input.bindingRef,
    ...(input.retirementSelection === undefined
      ? {}
      : { retirementSelection: input.retirementSelection }),
    now: input.now,
  });
  return input.operationId
    ? recordSchedulerExecutionOperation(coreDb, {
        attemptId: attempt.attemptId,
        operationId: input.operationId,
        submission: true,
        now: input.now,
      })
    : prepared;
}

/**
 * Prepares and queues real Core Harness state for owner-module tests only.
 * This helper supplies no native delivery authority or Workspace consumer acknowledgement.
 * @param coreDb Actual Core owner used by the scenario.
 * @param input Explicit command input and, when inspected separately, its exact prior preparation.
 * @returns The real queue owner's exact sequence.
 */
export async function queueTestPreparedHarnessOperation(
  coreDb: CoreDb,
  input: PrepareNanoHostHarnessOperationInput & {
    readonly prepared?: PreparedNanoHostHarnessOperation;
  },
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<number> {
  const prepared = input.prepared ?? prepareNanoHostHarnessOperation(coreDb, input);
  return await queueNanoHostHarnessOperation(coreDb, { ...input, prepared }, admitted);
}

/**
 * Models only an external Workspace consumer in a Core Harness owner-module test.
 * The actual Core owner validates and retains this opaque external acknowledgement.
 * This double proves no Workspace transaction, native clock or physical delivery.
 * @param coreDb Actual Core owner containing the exact receiver result.
 * @param input Explicit fixture namespace, binding, result selector and observation time.
 */
export async function acknowledgeTestExternalWorkspaceConsumer(
  coreDb: CoreDb,
  input: {
    readonly harnessInstanceId: string;
    readonly harnessBindingRef: string;
    readonly workspaceId: string;
    readonly turnId: string;
    readonly timestamp: string;
  },
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<void> {
  const inspect = (sqlite: CoreDb['sqlite']) =>
    sqlite
      .prepare(
        'SELECT result_json AS bytes FROM harness_instance_records WHERE harness_instance_id = ?'
      )
      .get(input.harnessInstanceId) as { bytes: string } | undefined;
  const row = admitted ? readAdmittedTestNanoHost(coreDb, inspect) : inspect(coreDb.sqlite);
  if (!row?.bytes)
    throw new Error('External consumer double requires the original retained result.');
  const result = JSON.parse(row.bytes) as Parameters<
    typeof acknowledgeNanoHostHarnessResult
  >[1]['result'];
  await acknowledgeNanoHostHarnessResult(
    coreDb,
    {
      result,
      harnessBindingRef: input.harnessBindingRef,
      timestamp: input.timestamp,
      consumerReceipt: JSON.stringify({
        workspaceId: input.workspaceId,
        turnId: input.turnId,
        executionId: `external-consumer-double:${result.operationId}`,
        stepId: `external-consumer-double:${result.sequence}`,
      }),
    },
    admitted
  );
}

/**
 * Changes one persisted B09 selection field, as an isolated selection-writer control.
 * A completed step is immutable, so the control lifts only its triggers around this one update.
 */
export function changeTestRetirementSelection(
  coreDb: CoreDb,
  attemptId: string,
  change: (selection: NonNullable<ReturnType<typeof readSchedulerRetirementSelection>>) => object
): void {
  const selection = readSchedulerRetirementSelection(coreDb, attemptId);
  if (!selection) throw new Error('The successor has no persisted retirement selection.');
  const triggers = coreDb.sqlite
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'control_execution_steps'`
    )
    .all() as Array<{ name: string; sql: string }>;
  const changed = coreDb.sqlite.transaction(() => {
    for (const { name } of triggers) coreDb.sqlite.exec(`DROP TRIGGER "${name}"`);
    const count = coreDb.sqlite
      .prepare(
        `UPDATE control_execution_steps
         SET invocation_json = json_set(invocation_json, '$.carriage.retirementSelection', json(?))
         WHERE execution_id = ? AND state = 'completed'
           AND json_extract(control_json, '$.kind') = 'resolve-setup'`
      )
      .run(JSON.stringify(change(selection)), `scheduler-lifecycle:${attemptId}`).changes;
    for (const { sql } of triggers) coreDb.sqlite.exec(sql);
    return count;
  })();
  if (changed !== 1) throw new Error('The retirement selection change did not apply once.');
}

/** Changes only the successor that the completed `successor` capture continuation names. */
export function relinkTestCaptureSuccessor(
  dataRoot: string,
  workspaceId: string,
  successorAttemptId: string
): number {
  const workspace = openWorkspaceDb(dataRoot, workspaceId);
  try {
    return workspace.sqlite
      .prepare(
        `UPDATE workspace_reconciliation_records
         SET payload_json = json_set(payload_json, '$.backendHandleSummary.successorAttemptId', ?)
         WHERE reconciliation_record_id LIKE 'wrr_capture_successor-%'`
      )
      .run(successorAttemptId).changes;
  } finally {
    workspace.sqlite.close();
  }
}
