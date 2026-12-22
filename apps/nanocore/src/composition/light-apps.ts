import { type ConnectorActions, createActionOperations } from '../action-operations.js';
import { createDefinitionOperations } from '../catalog/light-app-commands.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createPresentationOperations } from '../generative-ui/commands.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Workspace-owned Light Apps and their discoverable exports. */
export function createLightAppsModule(
  { dataRoot }: Pick<CoreServices, 'dataRoot'>,
  connectors?: ConnectorActions
): CoreModule {
  const kernel = createKernelOperations(dataRoot);
  return {
    owner: 'Light Apps',
    operations: {
      ...kernel,
      ...createDefinitionOperations(dataRoot),
      ...createPresentationOperations(dataRoot, kernel),
      ...createActionOperations(dataRoot, connectors),
    },
  };
}
