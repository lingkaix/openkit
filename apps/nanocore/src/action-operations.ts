import type { ACTION_OPERATION_DEFINITIONS, OperationOutput } from '@openkit/app-api-schemas';
import { type ActionCalls, actionNotFound } from './action-calls.js';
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

  async function* callable(workspaceId: string, context: AdmittedOperationContext, appId?: string) {
    if (!(await mayAlsoCall(owner, context, workspaceId, 'action.call'))) return;
    const access = lightAppAccess(dataRoot, workspaceId, context);
    for await (const actions of currentLightAppActions(access, appId))
      for (const action of actions) {
        const description = describeAction(action);
        if (description) yield description;
      }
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
    'action.describe': async ({ workspaceId, key, version, bindingRevision }, context) => {
      if (key.origin === 'app')
        for await (const description of callable(workspaceId, context, key.appId))
          if (
            description.key.actionId === key.actionId &&
            description.version === version &&
            description.bindingRevision === bindingRevision
          )
            return description;
      throw actionNotFound();
    },
    'action.call': calls.call,
  };
}
