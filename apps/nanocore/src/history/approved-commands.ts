import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import {
  executionCallIdForGate,
  type GateRecord,
  isCommandIntentApproval,
  isResponsibleUserCurrent,
  mapGateLifecycleError,
  rowToGateRecord,
  workspaceIdFromTarget,
} from './gate.js';
import { deliverOutcomes } from './gate-delivery.js';
import { selectGateRow } from './gate-records.js';
import { type HistoryRequest, historyDbKey, parseHistoryRequest } from './history-operations.js';
import { PendingRequestCommandError } from './pending-request-error.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/*
 * A command that a person approved runs at most once (A-PRT-58 to A-PRT-60). Its owner claims the
 * approval, runs the effect, and records what became of it. The effect may live in another
 * database, so no transaction covers the three steps: a claim without a recorded result means that
 * the result is unknown, and the command never runs again.
 */

/** What became of a claimed command. */
export interface CommandOutcome {
  readonly disposition: 'approved-executed' | 'execution-error' | 'outcome-unknown';
  readonly reason: string | null;
  /** Kept with the request until the requester has it. It holds no secret. */
  readonly result: Readonly<Record<string, unknown>> | null;
}

interface ClaimRequest extends HistoryRequest {
  readonly requestId: string;
  readonly operation: string;
}

interface FinishRequest extends HistoryRequest {
  readonly requestId: string;
  readonly outcome: CommandOutcome;
}

const DISPOSITIONS: readonly CommandOutcome['disposition'][] = [
  'approved-executed',
  'execution-error',
  'outcome-unknown',
];

function refuse(code: ApprovedStorageRefusalCode, check: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'execute' });
}

function requireText(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuse('invalid_request', field);
}

function requireRequest(tx: StorageReadTx, input: HistoryRequest, requestId: string) {
  const row = selectGateRow(tx, requestId);
  return row && input.owner.kind === 'workspace' && row.workspace_id === input.owner.workspaceId
    ? row
    : refuse('pending_request_not_found', 'request');
}

/** An event after the approval that takes away its ground, or null while it still holds. */
function lostGround(tx: StorageReadTx, row: StoredGateRow): string | null {
  const thread = tx.get<{ readonly status: string }>(
    'SELECT status FROM control_threads WHERE id = ?',
    row.thread_id
  );
  if (thread?.status !== 'active') return 'thread-not-active';
  return isResponsibleUserCurrent(tx, row) ? null : 'responsible-user-lost';
}

/** Changes the execution facts of one approved request. */
function recordExecution(
  ctx: StorageWriteContext,
  row: StoredGateRow,
  step: 'claim' | 'finish',
  facts: {
    readonly claim: StoredGateRow['claim'];
    readonly executionCallId?: string;
    readonly disposition?: StoredGateRow['disposition'];
    readonly dispositionReason?: string | null;
    readonly heldResultJson?: string | null;
  }
): void {
  try {
    runObjectFactWrite(ctx.tx, {
      kind: 'fact',
      object: 'Gate',
      ownerModule: 'History',
      subjectKey: { requestId: row.request_id },
      expectedVersion: row.updated_at,
      originalKey: `gate-${step}:${row.request_id}`,
      recordOriginalCommit: false,
      committedAt: ctx.now,
      decide: () => ({ authorized: true, patch: { ...facts, updatedAt: ctx.now } }),
    });
  } catch (error) {
    mapGateLifecycleError(error);
  }
}

const shared = {
  kind: 'write' as const,
  families: ['workspace'] as const,
  lifecycleObjects: ['Gate'] as const,
  bindSubject: (input: HistoryRequest) => historyDbKey(input.owner),
  // Only the owner of the command, as part of Core, may use an approval.
  authorize: (
    _ctx: unknown,
    { caller }: HistoryRequest
  ): StorageAuthorityDecision<StorageCaller> =>
    caller.kind === 'core'
      ? { allowed: true, grant: caller }
      : { allowed: false, refusal: 'forbidden' },
  receipt: { mode: 'none' as const },
  validateOutput: (value: unknown) => value as GateRecord,
  answer: {
    requested: (_ctx: StorageReadContext, input: { readonly requestId: string }) => input.requestId,
    key: (record: GateRecord) => record.requestId,
    project: (tx: StorageReadTx, input: HistoryRequest & { readonly requestId: string }) =>
      rowToGateRecord(requireRequest(tx, input, input.requestId)),
  },
};

export const approvedCommandOperations = defineOwnerStorageOperations('History', {
  claim: {
    ...shared,
    op: 'history.command.claim',
    effects: (_ctx: StorageReadContext, { requestId }: ClaimRequest): LifecycleEffect[] => [
      { object: 'Gate', subjectKey: { requestId }, endsIn: ['Approved'] },
    ],
    validateInput: (payload: unknown): ClaimRequest => ({
      ...parseHistoryRequest(payload),
      requestId: requireText(payload, 'requestId'),
      operation: requireText(payload, 'operation'),
    }),
    handler: (ctx: StorageWriteContext, input: ClaimRequest): void => {
      const row = requireRequest(ctx.tx, input, input.requestId);
      const record = rowToGateRecord(row);
      if (!isCommandIntentApproval(record) || record.governedIntent?.operation !== input.operation)
        refuse('pending_request_not_found', 'command');
      if (record.state === 'pending') refuse('pending_request_not_approved', 'state');
      if (record.resolution !== 'granted') refuse('pending_request_already_decided', 'state');
      if (record.claim !== 'unclaimed') refuse('pending_request_used', 'claim');
      const lost = lostGround(ctx.tx, row);
      recordExecution(
        ctx,
        row,
        'claim',
        lost
          ? { claim: 'finished', disposition: 'denied-not-executed', dispositionReason: lost }
          : { claim: 'claimed', executionCallId: executionCallIdForGate(row.request_id) }
      );
    },
  },
  finish: {
    ...shared,
    op: 'history.command.finish',
    // A command that began before the archive still ends, and the archive waits for that.
    whileArchiving: true,
    effects: (ctx: StorageReadContext, input: FinishRequest): LifecycleEffect[] => [
      {
        object: 'Gate',
        subjectKey: { requestId: input.requestId },
        endsIn: ['Approved'],
        optional: selectGateRow(ctx.tx, input.requestId)?.claim === 'finished',
      },
    ],
    validateInput: (payload: unknown): FinishRequest => {
      const { outcome } = payload as { outcome?: CommandOutcome };
      if (!outcome || !DISPOSITIONS.includes(outcome.disposition))
        refuse('invalid_request', 'outcome');
      return {
        ...parseHistoryRequest(payload),
        requestId: requireText(payload, 'requestId'),
        outcome,
      };
    },
    handler: (ctx: StorageWriteContext, input: FinishRequest): void => {
      const row = requireRequest(ctx.tx, input, input.requestId);
      const { disposition, reason, result } = input.outcome;
      if (row.claim === 'finished') {
        // A repeat of the recorded outcome is not a new write; another outcome never replaces it.
        if (row.disposition !== disposition || row.disposition_reason !== reason)
          refuse('pending_request_used', 'outcome');
        return;
      }
      if (row.claim !== 'claimed') refuse('pending_request_conflict', 'claim');
      const delivered = row.delivery === 'delivered' || row.delivery === 'closed-out';
      recordExecution(ctx, row, 'finish', {
        claim: 'finished',
        disposition,
        dispositionReason: reason,
        heldResultJson: result && !delivered ? JSON.stringify(result) : null,
      });
    },
  },
  claimed: {
    kind: 'read',
    op: 'history.command.claimed',
    families: ['workspace'],
    validateInput: parseHistoryRequest,
    bindSubject: shared.bindSubject,
    authorize: shared.authorize,
    validateOutput: (value: unknown) => value as string[],
    handler: (ctx: StorageReadContext): string[] =>
      ctx.tx
        .all<{ readonly request_id: string }>(
          `SELECT request_id FROM pending_requests
           WHERE claim = 'claimed' AND disposition IS NULL ORDER BY request_id`
        )
        .map((row) => row.request_id),
  },
});

const operations = approvedCommandOperations.ops;

function requestOf(workspaceId: string): HistoryRequest {
  return { owner: { kind: 'workspace', workspaceId }, caller: CORE_CALLER };
}

/** Runs one storage write of a command, so that Core knows whether it may have changed something. */
export type CommandEffect = <T>(write: () => Promise<T>) => Promise<T>;

/**
 * Runs a command that a person approved, at most once, and records what became of it.
 *
 * Check first whatever may pass by itself, such as a locked Vault: after the claim the approval is
 * used, also when the command fails. `execute` proves the authority of the command again with
 * current facts and puts every write into `effect`. Its result stays with the request until the
 * requester has it, so it holds no secret.
 *
 * It throws what `execute` threw. The request then tells whether nothing happened
 * (`execution-error`) or whether that is unknown (`outcome-unknown`).
 */
export async function runApprovedCommand<T extends Readonly<Record<string, unknown>>>(
  { dataRoot, owner, signal }: WorkspaceHistoryScope,
  command: { readonly requestId: string; readonly operation: string },
  execute: (request: GateRecord, effect: CommandEffect) => Promise<T>
): Promise<T> {
  const { workspaceId } = owner;
  const { requestId, operation } = command;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
  const { value: request } = await getCoreStorageClient(dataRoot).write(
    target,
    operations.claim,
    { ...requestOf(workspaceId), requestId, operation },
    { signal }
  );
  if (request.claim !== 'claimed') {
    await deliverOutcomes(dataRoot, workspaceId, request.threadId);
    throw new OperationError(
      'pending_request_invalidated',
      'The approval no longer holds. The command did not run.',
      409
    );
  }
  // The claim is committed: its outcome is recorded even when the caller is gone.
  const finish = (outcome: CommandOutcome) =>
    finishCommand(dataRoot, target, { workspaceId, requestId, outcome });
  let mayHaveChanged = false;
  let result: T;
  try {
    result = await execute(request, async (write) => {
      try {
        const written = await write();
        mayHaveChanged = true;
        return written;
      } catch (error) {
        if (!changedNothing(error)) mayHaveChanged = true;
        throw error;
      }
    });
    if (!mayHaveChanged) throw new Error(`The command ${operation} reported no effect.`);
  } catch (error) {
    await finish({
      disposition: mayHaveChanged ? 'outcome-unknown' : 'execution-error',
      reason: mayHaveChanged ? 'effect-unproven' : 'refused-before-effect',
      result: null,
    }).catch((failure) =>
      // The claim stays without an outcome; the next start records it as unknown.
      console.warn('The outcome of an approved command could not be recorded.', failure)
    );
    throw error;
  }
  await finish({ disposition: 'approved-executed', reason: null, result });
  return result;
}

async function finishCommand(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly outcome: CommandOutcome;
  }
): Promise<void> {
  const { workspaceId, ...rest } = input;
  await getCoreStorageClient(dataRoot).write(target, operations.finish, {
    ...requestOf(workspaceId),
    ...rest,
  });
}

/** Runs the exact call that an agent asked for. It answers what became of it, and never throws. */
export type CapturedCall = (request: GateRecord) => Promise<CommandOutcome>;

/**
 * Runs the call that a person just approved, and records what became of it.
 *
 * The approval claimed the call in its own write, so only the command that made this write may come
 * here. After a crash the next start records the call as unknown.
 */
export async function runCapturedCall(
  dataRoot: string,
  request: GateRecord,
  run: CapturedCall
): Promise<void> {
  const { workspaceId, requestId } = request;
  const outcome = await run(request);
  try {
    // Resolve the selected generation even during a drain. The worker admits only the registered ending.
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    await finishCommand(dataRoot, target, { workspaceId, requestId, outcome });
  } catch (error) {
    console.warn('The outcome of an approved call could not be recorded.', error);
  }
}

/** Whether the storage worker proved that a failed write left no change. */
export function changedNothing(error: unknown): boolean {
  return (
    error instanceof OperationError ||
    error instanceof PendingRequestCommandError ||
    (error instanceof ControlStoreWorkerError && error.commit === 'not-committed')
  );
}

/**
 * Records every command that an earlier process claimed and did not finish as unknown, also in a
 * Workspace that is archiving: its archive waits for the end of each command.
 *
 * Run it before anything can claim. A Workspace that fails keeps its claims: they never run again,
 * and the next start tries once more.
 */
export async function settleInterruptedCommands(dataRoot: string): Promise<void> {
  for (const target of await activeWorkspaceTargets(dataRoot, { withArchiving: true })) {
    const workspaceId = workspaceIdFromTarget(target);
    try {
      const interrupted = await getCoreStorageClient(dataRoot).read(
        target,
        operations.claimed,
        requestOf(workspaceId)
      );
      for (const requestId of interrupted)
        await finishCommand(dataRoot, target, {
          workspaceId,
          requestId,
          outcome: { disposition: 'outcome-unknown', reason: 'restart', result: null },
        });
    } catch (error) {
      console.warn('Interrupted commands of a Workspace could not be settled.', error);
    }
  }
}
