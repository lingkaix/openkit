import { createMaterialOperationImplementations } from '../material-operation-implementations.js';
import { createWorkspaceSyncOperationImplementations } from '../runtime/workspace-sync-operations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Files: Workspace Materials and Workspace filesystem synchronization/review operations. */
export function createFilesModule(services: CoreServices): CoreModule {
  const { admission, dataRoot } = services;
  return {
    owner: 'Files',
    operations: {
      ...createMaterialOperationImplementations({ admission, dataRoot }),
      ...createWorkspaceSyncOperationImplementations({ admission, dataRoot }),
    },
  };
}
