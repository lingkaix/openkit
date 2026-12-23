import type { SteerTaskRequest, SteerTaskResponse } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { CoreServices } from '../composition/core-module.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { IdempotencyKeyConflictError } from './idempotent-command.js';
import { STEER_REFUSALS, type TurnExecution } from './turn-execution.js';
import {
  type SteerInput,
  type SteerRecord,
  type SteerResult,
  steerItemId,
  turnSteerOperations,
} from './turn-steer-operations.js';
import { historyTarget, workspaceHistory } from './work-history.js';

const { dispatch, find, open, settle } = turnSteerOperations.ops;

/**
 * Sends the instruction of a person into a running Worker Turn (`task.steer`).
 *
 * The Item of the instruction is the only record of it. A repeat gets the result that the Item keeps
 * and never reaches the Worker again. Without a result the delivery is unknown, unless this process is
 * still working on it: then the repeat waits for the same delivery.
 */
export function createTurnSteering(
  { dataRoot, runtimeConfig }: CoreServices,
  {
    assistantTurns,
    execution,
  }: { readonly assistantTurns: AssistantTurns; readonly execution: TurnExecution | undefined }
): (request: SteerTaskRequest, context: AdmittedOperationContext) => Promise<SteerTaskResponse> {
  /** The instructions that this process delivers now, by their Item. */
  const inFlight = new Map<
    string,
    { readonly request: SteerTaskRequest; readonly answer: Promise<SteerTaskResponse> }
  >();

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
      authentication: context.authentication ?? null,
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
    const requireAgentWork = () =>
      assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    /** The answer to the first request and to every repeat of it. */
    const answer = ({ result }: Pick<SteerRecord, 'result'>): SteerTaskResponse => {
      if (result?.disposition === 'accepted') return { ...details, delivery: 'accepted' };
      if (result?.disposition !== 'refused') throw unknown();
      throw refusal(result.refusal ?? STEER_REFUSALS.unavailable);
    };

    const earlier = await client.read(await target('read'), find, command);
    if (earlier) return answer(earlier);

    requireAgentWork();
    if (!execution || assistantTurns.runs(turnId))
      throw new OperationError(
        STEER_REFUSALS.unsupported.code,
        STEER_REFUSALS.unsupported.message,
        409
      );
    const delivered: { result: SteerResult | null } = { result: null };
    let isStored = false;
    try {
      await execution.steer(
        { workspaceId, threadId, turnId },
        {
          itemId,
          open: async () => {
            const { value } = await client.write(await target('write'), open, command);
            isStored = true;
            // Another Core stored it first, so this one does not know whether it was sent.
            if (!value.isNew) throw unknown();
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
          settle: async (result) => {
            const { value } = await client.write(await target('write'), settle, {
              ...command,
              caller: CORE_CALLER,
              result,
            });
            delivered.result = value.result;
          },
        }
      );
    } catch (error) {
      if (!isStored) throw error;
      // The instruction may have arrived, and its result could not be stored.
      if (!(error instanceof OperationError && error.code === 'steer_outcome_unknown'))
        logRedactedErrorCause('steer_result_not_stored', error, { workspaceId, turnId });
      throw unknown();
    }
    return answer(delivered);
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
