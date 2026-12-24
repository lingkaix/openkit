import type { GOAL_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { CoreServices } from './composition/core-module.js';
import type { GoalCoordinator } from './internal-agents/goal-coordinator.js';
import type { NameNewThread } from './llm/title-generation.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { type Change, goalOperations } from './runtime/goal-commands.js';
import { COMPLETION_ACCEPTANCE, PLAN_APPROVAL } from './runtime/goal-decisions.js';
import { classifyCascadeGuard, previewCascadeImpact } from './runtime/work-lineage.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { workspaceTarget } from './storage/workspace-target.js';

type OmitAuthority<T> = T extends Change
  ? Omit<T, 'caller' | 'actor' | 'coordinatorTurnId'>
  : never;

/** Work that the Coordinator does itself. Everything else about a Goal is for a person to decide. */
const COORDINATOR_WORK: readonly string[] = [
  'goal.card.create',
  'goal.card.edit',
  'goal.card.cancel',
  'goal.plan.propose',
  COMPLETION_ACCEPTANCE,
] satisfies Change['operation'][];

/** Only the operation entry supplies who gives a command: a person, or a Turn of the Coordinator. */
export function createGoalOperationImplementations(
  { dataRoot, invoke }: Pick<CoreServices, 'dataRoot' | 'invoke'>,
  coordinator: GoalCoordinator,
  nameNewThread: NameNewThread
) {
  async function command(context: AdmittedOperationContext, input: OmitAuthority<Change>) {
    const byCoordinator =
      context.kind === 'coordinator' && COORDINATOR_WORK.includes(input.operation);
    if (context.kind !== 'public' && !byCoordinator)
      throw new OperationError('forbidden', 'A person must issue this Goal command.', 403);
    const target = await workspaceTarget(dataRoot, input.workspaceId, {
      access: 'write',
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    const result = await getCoreStorageClient(dataRoot).write(
      target,
      goalOperations.ops[input.operation],
      {
        ...input,
        ...(byCoordinator ? { coordinatorTurnId: context.turnId } : {}),
        caller: context.caller,
        actor: publicOperationActor(context),
      },
      { signal: context.signal }
    );
    const { goal } = result.value;
    if (goal) void coordinator.changed(goal.workspaceId, goal.threadId);
    if (goal && !result.replayed && input.operation === 'goal.create')
      nameNewThread({
        ...{ workspaceId: goal.workspaceId, threadId: goal.threadId, words: goal.intent },
        actor: context.actorRef,
      });
    return result.value;
  }
  async function view(
    context: AdmittedOperationContext,
    {
      workspaceId,
      threadId,
      goalId,
    }: { workspaceId: string; threadId: string; goalId?: string | undefined }
  ) {
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    return getCoreStorageClient(dataRoot).read(
      target,
      goalOperations.ops.read,
      { workspaceId, threadId, goalId, caller: context.caller },
      { signal: context.signal }
    );
  }
  /** The same decision as `approval.respond`, answered with the Goal that it changed. */
  async function decide(
    context: AdmittedOperationContext,
    operation: typeof PLAN_APPROVAL | typeof COMPLETION_ACCEPTANCE,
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
    'goal.card.create': (input, context) =>
      command(context, { ...input, operation: 'goal.card.create' }),
    'goal.card.edit': (input, context) =>
      command(context, { ...input, operation: 'goal.card.edit' }),
    'goal.card.cancel': async (input, context) => {
      const { confirmRunningCascade, ...rest } = input;
      const preview = await previewCascadeImpact(
        dataRoot,
        {
          workspaceId: rest.workspaceId,
          action: 'goal.card.cancel',
          threadId: rest.threadId,
          goalId: rest.goalId,
          cardId: rest.cardId,
        },
        context.caller,
        context.signal
      );
      const decision = classifyCascadeGuard(
        'goal.card.cancel',
        preview.affected,
        {
          kind: context.kind,
          delivery: context.delivery,
          ingress: context.ingress,
          actorKind: context.actorRef.kind,
        },
        confirmRunningCascade
      );
      if (!decision.allowed) {
        throw new OperationError(decision.code, decision.message, 409, {
          details: { action: 'goal.card.cancel', affected: decision.affected },
        });
      }
      const viewResult = await command(context, { ...rest, operation: 'goal.card.cancel' });
      return { ...viewResult, affected: preview.affected };
    },
    'goal.plan.propose': (input, context) =>
      command(context, { ...input, operation: 'goal.plan.propose' }),
    'goal.plan.approve': (input, context) => decide(context, PLAN_APPROVAL, input),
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
    'goal.cancel': async (input, context) => {
      const { confirmRunningCascade, ...rest } = input;
      const preview = await previewCascadeImpact(
        dataRoot,
        {
          workspaceId: rest.workspaceId,
          action: 'goal.cancel',
          threadId: rest.threadId,
          goalId: rest.goalId,
        },
        context.caller,
        context.signal
      );
      const decision = classifyCascadeGuard(
        'goal.cancel',
        preview.affected,
        {
          kind: context.kind,
          delivery: context.delivery,
          ingress: context.ingress,
          actorKind: context.actorRef.kind,
        },
        confirmRunningCascade
      );
      if (!decision.allowed) {
        throw new OperationError(decision.code, decision.message, 409, {
          details: { action: 'goal.cancel', affected: decision.affected },
        });
      }
      const viewResult = await command(context, { ...rest, operation: 'goal.cancel' });
      return { ...viewResult, affected: preview.affected };
    },
    'goal.read': (input, context) => view(context, input),
  } satisfies Partial<FamilyImplementations<typeof GOAL_OPERATION_DEFINITIONS>>;
}
