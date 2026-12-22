import { createGoalOperationImplementations } from '../goal-operation-implementations.js';
import { goalOperations } from '../runtime/goal-commands.js';
import { PLAN_APPROVAL } from '../runtime/goal-decisions.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Goal intent, cards and immutable Plans belong to the History of their Workspace. */
export function createGoalsModule(services: CoreServices): CoreModule {
  const { dataRoot } = services;
  return {
    owner: 'Goals',
    operations: createGoalOperationImplementations(services),
    commandIntentChecks: {
      // `approval.respond` has admitted the person; only the Goal decides whether the Plan still fits.
      [PLAN_APPROVAL]: async ({ workspaceId, requestId }) => {
        await getCoreStorageClient(dataRoot).read(
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          goalOperations.ops.approvable,
          { workspaceId, pendingRequestId: requestId, caller: CORE_CALLER }
        );
      },
    },
  };
}
