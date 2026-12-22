import type { GOAL_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { type Change, goalOperations } from './runtime/goal-commands.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { workspaceTarget } from './storage/workspace-target.js';

type OmitAuthority<T> = T extends Change ? Omit<T, 'caller' | 'actor'> : never;

/** Only the operation entry supplies a person. A Coordinator needs its own live Turn proof. */
export function createGoalOperationImplementations(dataRoot: string) {
  async function command(context: AdmittedOperationContext, input: OmitAuthority<Change>) {
    if (context.kind !== 'public')
      throw new OperationError('forbidden', 'A person must issue this Goal command.', 403);
    const target = await workspaceTarget(dataRoot, input.workspaceId, {
      access: 'write',
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    const result = await getCoreStorageClient(dataRoot).write(
      target,
      goalOperations.ops[input.operation],
      { ...input, caller: context.caller, actor: publicOperationActor(context) },
      { signal: context.signal }
    );
    return result.value;
  }
  return {
    'goal.create': (input, context) => command(context, { ...input, operation: 'goal.create' }),
    'goal.intent.revise': (input, context) =>
      command(context, { ...input, operation: 'goal.intent.revise' }),
    'goal.card.create': (input, context) =>
      command(context, { ...input, operation: 'goal.card.create' }),
    'goal.card.edit': (input, context) =>
      command(context, { ...input, operation: 'goal.card.edit' }),
    'goal.card.cancel': (input, context) =>
      command(context, { ...input, operation: 'goal.card.cancel' }),
    'goal.cancel': (input, context) => command(context, { ...input, operation: 'goal.cancel' }),
    'goal.read': async (input, context) => {
      const target = await workspaceTarget(dataRoot, input.workspaceId, {
        access: 'read',
        signal: context.signal,
      });
      await context.recheckAdmission?.();
      return getCoreStorageClient(dataRoot).read(
        target,
        goalOperations.ops.read,
        { ...input, caller: context.caller },
        { signal: context.signal }
      );
    },
  } satisfies Partial<FamilyImplementations<typeof GOAL_OPERATION_DEFINITIONS>>;
}
