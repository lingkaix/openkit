import { createAutomationOperationImplementations } from '../automation-operations.js';
import { AutomationStore } from '../lib/automation-store.js';
import { OperationError } from '../operation-error.js';
import { createSchedulerAdmissionOperationImplementations } from '../runtime/scheduler-admission-operations.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { findWorkerCheckpointByTurnOffMain } from '../runtime/worker-checkpoints.js';
import type { CoreDb } from '../storage/db.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live Execution objects exported to later owner modules as Execution grows. */
export interface ExecutionCoreModule extends CoreModule {
  readonly automationStore: AutomationStore;
  /** Runs admitted Worker Turns. While it is absent, Turn admission refuses to start one. */
  readonly turnExecution?: TurnExecution | undefined;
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
      recoveryCheckpoint: async (workspaceId, turnId) => {
        const checkpoint = await findWorkerCheckpointByTurnOffMain(dataRoot, workspaceId, turnId);
        if (!checkpoint) {
          throw new OperationError('not_found', 'Worker checkpoint not found.', 404);
        }
        return {
          workspaceId: checkpoint.workspaceId,
          threadId: checkpoint.threadId,
        };
      },
    },
  };
}
