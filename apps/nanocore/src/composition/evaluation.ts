import { createEvaluationOperationImplementations } from '../evaluation/evaluation-operations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Evaluation: immutable candidate-set membership, human selection, and exact-source judgements. */
export function createEvaluationModule({ dataRoot }: CoreServices): CoreModule {
  return {
    owner: 'Evaluation',
    operations: createEvaluationOperationImplementations({ dataRoot }),
  };
}
