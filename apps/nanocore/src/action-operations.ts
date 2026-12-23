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
import { mayAlsoCall, type OperationAdmissionOwner } from './operation-admission.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';

/**
 * Finds, describes and runs the Actions of a Workspace.
 *
 * An Action is found only by who may call it now. `action.read` has no implementation: an App exports
 * changes only, so nothing could be read.
 */
export function createActionOperations(
  owner: OperationAdmissionOwner,
  calls: ActionCalls
): Omit<FamilyImplementations<typeof ACTION_OPERATION_DEFINITIONS>, 'action.read'> {
  const { dataRoot } = owner;

  const mayCall = (workspaceId: string, context: AdmittedOperationContext) =>
    mayAlsoCall(owner, context, workspaceId, 'action.call');

  async function* callable(workspaceId: string, context: AdmittedOperationContext) {
    if (!(await mayCall(workspaceId, context))) return;
    for await (const actions of currentLightAppActions(
      lightAppAccess(dataRoot, workspaceId, context)
    ))
      for (const action of actions) {
        const description = describeAction(action);
        if (description) yield description;
      }
  }

  async function describe(
    input: OperationInput<'action.describe'>,
    context: AdmittedOperationContext
  ) {
    if (!(await mayCall(input.workspaceId, context))) throw actionNotFound();
    return await describeNamedAction(dataRoot, input, context);
  }

  return {
    'action.search': async ({ workspaceId, query, limit }, context) => {
      const term = query.trim().toLowerCase();
      const items: OperationOutput<'action.search'>['items'] = [];
      for await (const { input: _input, output: _output, ...summary } of callable(
        workspaceId,
        context
      )) {
        if (
          ![summary.key.actionId, summary.purpose].some((text) => text.toLowerCase().includes(term))
        )
          continue;
        items.push(summary);
        if (items.length === limit) break;
      }
      return { items };
    },
    'action.describe': (input, context) => describe(input, context).catch(asUnknownAction),
    'action.call': calls.call,
  };
}
