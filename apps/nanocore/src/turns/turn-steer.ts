import type { SteerTaskRequest, SteerTaskResponse } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { CoreServices } from '../composition/core-module.js';
import { historyTarget, workspaceHistory } from '../history/work-history.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { requireAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { STEER_REFUSALS, type TurnExecution } from '../runtime/turn-execution.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import {
  type SteerInput,
  type SteerRecord,
  type SteerReport,
  type SteerResult,
  steerItemId,
  turnSteerOperations,
} from './turn-steer-operations.js';

const RECOVERY_REQUIRED = APPROVED_STORAGE_REFUSALS.recovery_required;
const { addReport, dispatch, find, open, settle } = turnSteerOperations.ops;

/**
 * The instructions whose senders this process still lets wait, by their Item. They are not a record:
 * only the Item tells what became of an instruction.
 */
export type SteerDeliveries = Map<
  string,
  { readonly request: SteerTaskRequest; readonly answer: Promise<SteerTaskResponse> }
>;

/**
 * Sends the instruction of a person into a running Worker Turn (`task.steer`).
 *
 * The Item of the instruction is the only record of it. A repeat gets the result that the Item keeps
 * and never reaches the Worker again. While this process still delivers it, the repeat waits for the
 * same delivery. An Item without a result that nobody delivers any more proves nothing, so its
 * request cannot be answered at all.
 */
export function createTurnSteering(
  { dataRoot, runtimeConfig }: CoreServices,
  {
    assistantTurns,
    execution,
    inFlight,
  }: {
    readonly assistantTurns: AssistantTurns;
    readonly execution: TurnExecution | undefined;
    readonly inFlight: SteerDeliveries;
  }
): (request: SteerTaskRequest, context: AdmittedOperationContext) => Promise<SteerTaskResponse> {
  async function steer(
    itemId: string,
    { workspaceId, threadId, turnId, requestId, input: text }: SteerTaskRequest,
    context: AdmittedOperationContext
  ): Promise<SteerTaskResponse> {
    const { owner, caller } = workspaceHistory(dataRoot, workspaceId, context.caller);
    // A lost connection does not take back an instruction, so its signal is not passed on.
    const scope = { dataRoot, owner, caller };
    const client = getCoreStorageClient(dataRoot);
    const target = async (access: 'read' | 'write') =>
      (await historyTarget(scope, access)) as StorageDbTarget<'workspace'>;
    const command: SteerInput = {
      owner,
      caller,
      contentRoot: contentMount(dataRoot, owner).root,
      requestId,
      actor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      authentication: context.authentication ?? null,
      ingress: context.ingress,
      threadId,
      turnId,
      text,
    };
    const details = { workspaceId, threadId, turnId, inputItemId: itemId };
    const refusal = ({
      code,
      message,
      status = 409,
    }: Pick<OperationError, 'code' | 'message'> & { readonly status?: number }) =>
      new OperationError(code, message, status, { details });
    const unknown = () =>
      refusal({
        code: 'steer_outcome_unknown',
        message:
          'Nobody can tell whether the Worker took this instruction. Look at the run before you send it again.',
      });
    const inspect = () => refusal({ code: 'recovery_required', ...RECOVERY_REQUIRED });
    const requireAgentWork = () =>
      requireAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    /** The answer to the first request and to every repeat of it. */
    const answer = (result: SteerResult): SteerTaskResponse => {
      if (result.disposition === 'accepted') return { ...details, delivery: 'accepted' };
      if (result.disposition === 'unknown') throw unknown();
      throw refusal(result.refusal ?? STEER_REFUSALS.unavailable);
    };
    /** Stores the result, unless there is one, and adds the report that came after it. */
    const store = async (result: SteerResult, report: SteerReport | null): Promise<SteerRecord> => {
      const asCore = { ...command, caller: CORE_CALLER };
      const { value } = await client.write(await target('write'), settle, {
        ...asCore,
        result,
        report,
      });
      if (!report || value.report) return value;
      return (await client.write(await target('write'), addReport, { ...asCore, report })).value;
    };

    const earlier = await client.read(await target('read'), find, command);
    if (earlier) {
      if (!earlier.result) throw inspect();
      // The rules for receipts tell a repeat from another instruction with the same request id.
      const repeat = await client.findReplay(await target('write'), settle, {
        ...command,
        caller: CORE_CALLER,
        result: earlier.result,
        report: null,
      });
      if (!repeat?.value.result) throw inspect();
      return answer(repeat.value.result);
    }

    requireAgentWork();
    if (!execution || assistantTurns.runs(turnId))
      throw new OperationError(
        STEER_REFUSALS.unsupported.code,
        STEER_REFUSALS.unsupported.message,
        409
      );
    const delivered: { result: SteerResult | null } = { result: null };
    let isOpen = false;
    try {
      await execution.steer(
        { workspaceId, threadId, turnId },
        {
          itemId,
          requestId,
          open: async () => {
            const { value } = await client.write(await target('write'), open, command);
            // Somebody else stored it first, so nobody here knows whether it was sent.
            if (!value.isNew) throw inspect();
            isOpen = true;
          },
          // The instruction may have waited for a Worker that was out of reach, so everything that
          // admitted it is decided again.
          dispatch: async (carrier) => {
            await context.recheckAdmission?.();
            requireAgentWork();
            const { value } = await client.write(await target('write'), dispatch, {
              ...command,
              command: carrier,
            });
            return value;
          },
          settle: async (result, report) => {
            try {
              const stored = await store(result, report);
              delivered.result = stored.result;
              return stored.report?.fingerprint ?? null;
            } catch (error) {
              logRedactedErrorCause('steer_result_not_stored', error, { workspaceId, turnId });
              throw error;
            }
          },
        }
      );
    } catch (error) {
      if (!isOpen) throw error;
      // The write failed, but it may have been committed, or the report was stored meanwhile.
      const known = await client.read(await target('read'), find, command).catch(() => null);
      delivered.result = known?.result ?? null;
    }
    // Without a stored result this answer says only that the delivery is unknown now.
    if (!delivered.result) throw unknown();
    return answer(delivered.result);
  }

  return (request, context) => {
    const { workspaceId, threadId, requestId } = request;
    const itemId = steerItemId({
      actor: context.actorRef,
      owner: { kind: 'workspace', workspaceId },
      threadId,
      requestId,
    });
    const same = inFlight.get(itemId);
    if (same) {
      if (same.request.turnId !== request.turnId || same.request.input !== request.input)
        throw new IdempotencyKeyConflictError();
      return same.answer;
    }
    const answer = steer(itemId, request, context).finally(() => inFlight.delete(itemId));
    inFlight.set(itemId, { request, answer });
    return answer;
  };
}
