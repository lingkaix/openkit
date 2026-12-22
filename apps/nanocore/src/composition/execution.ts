import { createAutomationOperationImplementations } from '../automation-operations.js';
import { AutomationStore } from '../lib/automation-store.js';
import { createSchedulerAdmissionOperationImplementations } from '../runtime/scheduler-admission-operations.js';
import type { CoreDb } from '../storage/db.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live Execution objects exported to later owner modules as Execution grows. */
export interface ExecutionCoreModule extends CoreModule {
  readonly automationStore: AutomationStore;
}

/** Execution: Automations, Scheduler queue operations, and Worker execution loops. */
export function createExecutionModule(services: CoreServices): ExecutionCoreModule {
  const { dataRoot, runtimeConfig } = services;
  const automationStore = new AutomationStore({ dataRoot } as CoreDb);

  return {
    owner: 'Execution',
    automationStore,
    operations: {
      ...createAutomationOperationImplementations({
        automationStore,
        dataRoot,
      }),
      ...createSchedulerAdmissionOperationImplementations({
        dataRoot,
        runtimeConfig,
      }),
    },
    readers: {
      automation: (automationId) => automationStore.getAutomationLineage(automationId),
    },
  };
}
