import type { ActionCalls } from '../generative-kernel/action-calls.js';
import { createActionOperations } from '../generative-kernel/action-operations.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createDefinitionOperations } from '../generative-kernel/light-app-commands.js';
import { createPresentationOperations } from '../generative-ui/commands.js';
import { actionConditions } from '../policy/action-conditions.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Workspace-owned Light Apps and the Actions that they export. */
export function createLightAppsModule(
  { admission, dataRoot }: Pick<CoreServices, 'admission' | 'dataRoot'>,
  actions: ActionCalls
): CoreModule {
  const kernel = createKernelOperations(dataRoot, async (context, workspaceId) => {
    if (context.kind === 'worker') {
      const worker = await admission.readers.worker?.(context, 'action.execute');
      return (
        !worker ||
        actionConditions(admission, context, workspaceId, 'action.execute', worker.people).length >
          0
      );
    }
    if (actionConditions(admission, context, workspaceId, 'action.execute').length > 0) return true;
    return !isWorkspaceOperationAuthorized(admission, context.actor, workspaceId, {
      mutating: true,
      policyOperation: 'action.execute',
    });
  });
  return {
    owner: 'Light Apps',
    operations: {
      ...kernel,
      ...createDefinitionOperations(dataRoot),
      ...createPresentationOperations(dataRoot, kernel),
      ...createActionOperations(dataRoot, actions),
    },
  };
}
