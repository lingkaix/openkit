import type {
  ACTION_OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import {
  type ActionCalls,
  actionNotFound,
  asUnknownAction,
  describeNamedAction,
} from './action-calls.js';
import { describeAction } from './action-descriptions.js';
import { currentLightAppActions, lightAppAccess } from './generative-kernel/commands.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';

/**
 * Reads Actions for who may call them, and returns null for everybody else.
 *
 * An App can export another Action while Core reads. So the right to call is asked for again after the
 * read, and nothing is told that was read after this right ended.
 */
async function forWhoMayCall<T>(
  context: AdmittedOperationContext,
  read: () => Promise<T>
): Promise<T | null> {
  if (!context.mayCallActions) return null;
  const found = await read();
  await context.recheckAdmission?.();
  return context.mayCallActions ? found : null;
}

/**
 * Finds, describes and runs the Actions of a Workspace.
 *
 * An Action is found only by who may call it now. `action.read` has no implementation: an App exports
 * changes only, so nothing could be read.
 */
export function createActionOperations(
  dataRoot: string,
  calls: ActionCalls
): Omit<FamilyImplementations<typeof ACTION_OPERATION_DEFINITIONS>, 'action.read'> {
  async function search(
    { workspaceId, query, limit }: OperationInput<'action.search'>,
    context: AdmittedOperationContext
  ) {
    const term = query.trim().toLowerCase();
    const items: OperationOutput<'action.search'>['items'] = [];
    for await (const actions of currentLightAppActions(
      lightAppAccess(dataRoot, workspaceId, context)
    ))
      for (const action of actions) {
        const description = describeAction(action);
        if (!description) continue;
        const { input: _input, output: _output, ...summary } = description;
        if (
          ![summary.key.actionId, summary.purpose].some((text) => text.toLowerCase().includes(term))
        )
          continue;
        items.push(summary);
        if (items.length === limit) return items;
      }
    return items;
  }

  return {
    'action.search': async (input, context) => ({
      items: (await forWhoMayCall(context, () => search(input, context))) ?? [],
    }),
    'action.describe': async (input, context) => {
      const found = await forWhoMayCall(context, () =>
        describeNamedAction(dataRoot, input, context)
      ).catch(asUnknownAction);
      if (!found) throw actionNotFound();
      return found;
    },
    'action.call': calls.call,
  };
}
