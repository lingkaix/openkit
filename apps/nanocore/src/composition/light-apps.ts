import { type ConnectorActions, createActionOperations } from '../action-operations.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Workspace-owned Light Apps and their discoverable exports. */
export function createLightAppsModule(
  { dataRoot }: Pick<CoreServices, 'dataRoot'>,
  connectors?: ConnectorActions
): CoreModule {
  return {
    owner: 'Light Apps',
    operations: {
      ...createKernelOperations(dataRoot),
      ...createActionOperations(dataRoot, connectors),
    },
  };
}
