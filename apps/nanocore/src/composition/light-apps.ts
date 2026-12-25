import type { ActionCalls } from '../action-calls.js';
import { createActionOperations } from '../action-operations.js';
import {
  currentWorkspaceAuthority,
  isWorkspaceOperationAuthorized,
} from '../auth/operation-authorizer.js';
import { createDefinitionOperations } from '../catalog/light-app-commands.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createPresentationOperations } from '../generative-ui/commands.js';
import { actionConditions } from '../policy/action-conditions.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Workspace-owned Light Apps and the Actions that they export. */
export function createLightAppsModule(
  { admission, dataRoot }: Pick<CoreServices, 'admission' | 'dataRoot'>,
  actions: ActionCalls
): CoreModule {
  const kernel = createKernelOperations(dataRoot, (context, workspaceId) => {
    if (actionConditions(admission, context, workspaceId, 'action.execute').length > 0) return true;
    return context.kind === 'worker'
      ? currentWorkspaceAuthority(
          admission,
          workspaceId,
          context.actorRef,
          'action.execute',
          true
        ) === null
      : !isWorkspaceOperationAuthorized(admission, context.actor, workspaceId, {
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
