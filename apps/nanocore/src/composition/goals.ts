import { createGoalOperationImplementations } from '../goal-operation-implementations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Goal intent, cards and immutable Plans belong to the History of their Workspace. */
export function createGoalsModule({ dataRoot }: CoreServices): CoreModule {
  return { owner: 'Goals', operations: createGoalOperationImplementations(dataRoot) };
}
