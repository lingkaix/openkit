import type { GOAL_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { CoreServices } from '../composition/core-module.js';
import { formatCascadeConfirmationRefusal, previewCascadeImpact } from '../history/work-lineage.js';
import type { NameNewThread } from '../llm/title-generation.js';
import { admitRequest } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type Change, goalOperations } from './goal-commands.js';
import type { GoalCoordinator } from './goal-coordinator.js';
import { BOARD_CHANGE_APPROVAL, COMPLETION_ACCEPTANCE } from './goal-decisions.js';
import {
  assertWorkspaceWideKnowledgePages,
  readProjectedGoal,
  readProjectedGoalGraph,
} from './index.js';

type OmitAuthority<T> = T extends Change
  ? Omit<T, 'caller' | 'actor' | 'coordinatorTurnId'>
  : never;

/** Work that the Coordinator does itself. Delegation, settings, pause/resume and approvals belong to people. */
const COORDINATOR_WORK: readonly string[] = [
  'goal.card.create',
  'goal.card.edit',
  'goal.card.cancel',
  BOARD_CHANGE_APPROVAL,
  'goal.entry.add',
  COMPLETION_ACCEPTANCE,
] satisfies Change['operation'][];

/** Only the operation entry supplies who gives a command: a person, or a Turn of the Coordinator. */
export function createGoalOperationImplementations(
  { admission, dataRoot, invoke }: Pick<CoreServices, 'admission' | 'dataRoot' | 'invoke'>,
  coordinator: GoalCoordinator,
  nameNewThread: NameNewThread
) {
  const readContextOf = (context: AdmittedOperationContext, goalThreadId: string) => {
    const toModel = context.kind === 'coordinator' || context.delivery === 'model';
    const outputThreadId = toModel
      ? (context.queryContext?.threadId ??
        (context.kind === 'coordinator' ? context.threadId : goalThreadId))
      : null;
    return {
      caller: context.caller,
      outputThreadId,
      toModel,
      signal: context.signal,
    };
  };

  async function commandWithReplay(
    context: AdmittedOperationContext,
    input: OmitAuthority<Change>
  ) {
    const byCoordinator =
      context.kind === 'coordinator' && COORDINATOR_WORK.includes(input.operation);
    if (context.kind !== 'public' && !byCoordinator)
      throw new OperationError('forbidden', 'A person must issue this Goal command.', 403);
    const actor = publicOperationActor(context);
    // A creation may publish a handoff on its origin. An entry can be written on a Task.
    const destination =
      input.operation === 'goal.create'
        ? input.originThreadId
        : input.operation === 'goal.entry.add' && input.targetThreadId !== input.threadId
          ? input.targetThreadId
          : undefined;
    await context.recheckAdmission?.();
    const linkedKnowledgePages: string[] = [];
    if (input.operation === 'goal.card.create' || input.operation === 'goal.card.edit') {
      if (input.designatedKnowledgePages?.length) {
        linkedKnowledgePages.push(...input.designatedKnowledgePages);
      }
    } else if (input.operation === BOARD_CHANGE_APPROVAL) {
      for (const op of input.operations) {
        if (
          (op.op === 'card.create' || op.op === 'card.edit') &&
          op.designatedKnowledgePages?.length
        ) {
          linkedKnowledgePages.push(...op.designatedKnowledgePages);
        }
      }
    }
    if (linkedKnowledgePages.length > 0 && input.operation !== 'goal.create') {
      await assertWorkspaceWideKnowledgePages(
        dataRoot,
        {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          goalId: input.goalId,
          pages: linkedKnowledgePages,
        },
        context.caller,
        context.signal
      );
    }
    const write = async (caller: typeof context.caller) => {
      const target = await workspaceTarget(dataRoot, input.workspaceId, {
        access: 'write',
        signal: context.signal,
      });
      return getCoreStorageClient(dataRoot).write(
        target,
        goalOperations.ops[input.operation],
        {
          ...input,
          ...(byCoordinator ? { coordinatorTurnId: context.turnId } : {}),
          contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId: input.workspaceId })
            .root,
          caller,
          actor,
        },
        { signal: context.signal }
      );
    };
    const result = destination
      ? await admitRequest(
          admission,
          actor,
          {
            workspaceId: input.workspaceId,
            threadId: destination,
            policyOperation: 'workspace.write',
            mutating: true,
          },
          write
        )
      : await write(context.caller);
    const writtenGoal = result.value.goal;
    const projectedValue = writtenGoal
      ? {
          ...(await readProjectedGoal(
            dataRoot,
            {
              workspaceId: writtenGoal.workspaceId,
              threadId: writtenGoal.threadId,
              goalId: writtenGoal.goalId,
            },
            readContextOf(context, writtenGoal.threadId)
          )),
          ...(result.value.affected !== undefined ? { affected: result.value.affected } : {}),
        }
      : result.value;
    const projectedResult = { ...result, value: projectedValue };
    const { goal } = projectedValue;
    if (goal) void coordinator.changed(goal.workspaceId, goal.threadId);
    if (goal && !result.replayed && input.operation === 'goal.create')
      nameNewThread({
        ...{ workspaceId: goal.workspaceId, threadId: goal.threadId, words: goal.intent },
        actor: context.actorRef,
        requestActor: publicOperationActor(context),
      });
    return projectedResult;
  }
  async function command(context: AdmittedOperationContext, input: OmitAuthority<Change>) {
    return (await commandWithReplay(context, input)).value;
  }
  async function runCascadingGoalCommand<Op extends 'goal.cancel' | 'goal.card.cancel'>(
    context: AdmittedOperationContext,
    operation: Op,
    input: Omit<Extract<OmitAuthority<Change>, { operation: Op }>, 'operation' | 'modelRole'>
  ) {
    if (context.modelRole === undefined) {
      throw new OperationError(
        'forbidden',
        'Missing admission modelRole; cannot verify cascade caller authority.',
        403
      );
    }
    const cardId = 'cardId' in input && typeof input.cardId === 'string' ? input.cardId : undefined;
    const previewInput = {
      workspaceId: input.workspaceId,
      action: operation,
      threadId: input.threadId,
      goalId: input.goalId,
      ...(cardId !== undefined ? { cardId } : {}),
    };
    try {
      const result = await commandWithReplay(context, {
        ...input,
        operation,
        modelRole: context.modelRole,
      } as OmitAuthority<Change>);
      // `affected` is projected directly inside the Goal write transaction on a fresh commit
      // and omitted automatically on an idempotent replay (N5-B1).
      return result.value;
    } catch (error) {
      if (
        (error instanceof StorageOperationRefusalError || error instanceof OperationError) &&
        error.code === 'cascade_confirmation_required'
      ) {
        const fresh = await previewCascadeImpact(
          dataRoot,
          previewInput,
          context.caller,
          context.signal
        );
        const refusal = formatCascadeConfirmationRefusal({
          action: operation,
          affected: fresh.affected,
          confirmationDigest: fresh.confirmationDigest,
          isModelCaller: context.modelRole !== null,
        });
        throw new OperationError('cascade_confirmation_required', refusal.message, 409, {
          details: refusal.details,
          cause: error,
        });
      }
      throw error;
    }
  }
  async function view(
    context: AdmittedOperationContext,
    {
      workspaceId,
      threadId,
      goalId,
      inputAt,
    }: {
      workspaceId: string;
      threadId: string;
      goalId?: string | undefined;
      inputAt?: { cardId: string; revision: number } | undefined;
    }
  ) {
    await context.recheckAdmission?.();
    return readProjectedGoal(
      dataRoot,
      { workspaceId, threadId, goalId, inputAt },
      readContextOf(context, threadId)
    );
  }
  /** The same decision as `approval.respond`, answered with the Goal that it changed. */
  async function decide(
    context: AdmittedOperationContext,
    operation: typeof BOARD_CHANGE_APPROVAL | typeof COMPLETION_ACCEPTANCE,
    input: {
      workspaceId: string;
      threadId: string;
      goalId: string;
      pendingRequestId: string;
      requestId: string;
      decision: 'granted' | 'denied';
    }
  ) {
    const { workspaceId, threadId, goalId, pendingRequestId, requestId, decision } = input;
    if (context.kind !== 'public')
      throw new OperationError('forbidden', 'A person must decide about a Goal.', 403);
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    const { turnId } = await getCoreStorageClient(dataRoot).read(
      target,
      goalOperations.ops.request,
      { workspaceId, threadId, goalId, pendingRequestId, operation, caller: context.caller },
      { signal: context.signal }
    );
    await invoke(
      'approval.respond',
      { workspaceId, threadId, turnId, approvalRequestId: pendingRequestId, decision, requestId },
      {
        kind: 'public',
        actor: publicOperationActor(context),
        ...(context.delivery ? { delivery: context.delivery } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
        ...(context.recheckEntry ? { recheckEntry: context.recheckEntry } : {}),
      }
    );
    return view(context, { workspaceId, threadId, goalId });
  }
  return {
    'goal.create': (input, context) => command(context, { ...input, operation: 'goal.create' }),
    'goal.intent.revise': (input, context) =>
      command(context, { ...input, operation: 'goal.intent.revise' }),
    'goal.settings.update': (input, context) =>
      command(context, { ...input, operation: 'goal.settings.update' }),
    'goal.pause': (input, context) => command(context, { ...input, operation: 'goal.pause' }),
    'goal.resume': (input, context) => command(context, { ...input, operation: 'goal.resume' }),
    'goal.card.create': (input, context) =>
      command(context, { ...input, operation: 'goal.card.create' }),
    'goal.card.edit': (input, context) =>
      command(context, { ...input, operation: 'goal.card.edit' }),
    'goal.card.cancel': (input, context) =>
      runCascadingGoalCommand(context, 'goal.card.cancel', input),
    'goal.change.propose': (input, context) => {
      const { summary, operations, applyDirectly, pendingRequestId, decision, ...address } = input;
      if (summary && operations && !pendingRequestId && !decision) {
        return command(context, {
          ...address,
          summary,
          operations,
          ...(applyDirectly !== undefined ? { applyDirectly } : {}),
          operation: BOARD_CHANGE_APPROVAL,
        });
      }
      if (summary || operations || !pendingRequestId || !decision) {
        throw new OperationError(
          'invalid_request',
          'Give either a board change batch (summary and operations), or a pendingRequestId and decision.',
          400
        );
      }
      return decide(context, BOARD_CHANGE_APPROVAL, { ...address, pendingRequestId, decision });
    },
    'goal.entry.add': (input, context) => {
      return command(context, {
        ...input,
        entry: input.entry,
        operation: 'goal.entry.add',
      });
    },
    'goal.conversation.link': (input, context) =>
      command(context, { ...input, operation: 'goal.conversation.link' }),
    'goal.completion.accept': (input, context) => {
      const { candidate, pendingRequestId, decision, ...address } = input;
      if (candidate && !pendingRequestId && !decision)
        return command(context, { ...address, candidate, operation: COMPLETION_ACCEPTANCE });
      if (candidate || !pendingRequestId || !decision)
        throw new OperationError(
          'invalid_request',
          'Give either a candidate, or the request and the decision about it.',
          400
        );
      return decide(context, COMPLETION_ACCEPTANCE, { ...address, pendingRequestId, decision });
    },
    'goal.cancel': (input, context) => runCascadingGoalCommand(context, 'goal.cancel', input),
    'goal.read': (input, context) => view(context, input),
    'goal.graph': async (input, context) => {
      await context.recheckAdmission?.();
      return readProjectedGoalGraph(
        dataRoot,
        {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          goalId: input.goalId,
          cardId: input.cardId,
        },
        readContextOf(context, input.threadId)
      );
    },
  } satisfies FamilyImplementations<typeof GOAL_OPERATION_DEFINITIONS>;
}
