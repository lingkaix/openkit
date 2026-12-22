import type {
  EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS,
  EVALUATION_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  addEvaluationJudgementOffMain,
  createCandidateSetOffMain,
  listCandidateSetsOffMain,
  readCandidateSetOffMain,
  selectCandidateSetOffMain,
} from './evaluation-storage.js';

type EvaluationOperations = typeof EVALUATION_OPERATION_DEFINITIONS &
  Pick<typeof EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS, 'evaluation.judgement-add'>;

function requireHumanWorkspaceAccess(context: AdmittedOperationContext): void {
  if (
    context.kind !== 'public' ||
    context.actorRef.kind !== 'user' ||
    context.actorRef.id !== context.actor.userId
  ) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      'Human Workspace access is required.',
      WORKSPACE_ACCESS_DENIED.status
    );
  }
}

async function mapEvaluationBoundary<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OperationError) throw error;
    if (error instanceof StorageOperationRefusalError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    if (error instanceof IdempotencyKeyConflictError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    if (error instanceof StoreRecordNotFoundError) {
      throw new OperationError('not_found', 'Candidate Workspace or source not found.', 404, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Joins the five Evaluation operations to off-Main Workspace storage on the shared path. */
export function createEvaluationOperationImplementations({
  dataRoot,
}: {
  readonly dataRoot: string;
}) {
  return {
    'evaluation.candidate-set-create': (input, context) =>
      mapEvaluationBoundary(async () => {
        requireHumanWorkspaceAccess(context);
        return createCandidateSetOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          caller: context.caller,
          actor: context.actorRef,
          requestId: input.requestId,
          candidates: input.candidates,
          signal: context.signal,
        });
      }),

    'evaluation.candidate-set-list': (input, context) =>
      mapEvaluationBoundary(async () => {
        requireHumanWorkspaceAccess(context);
        const items = await listCandidateSetsOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          caller: context.caller,
          signal: context.signal,
        });
        return { items };
      }),

    'evaluation.candidate-set-read': (input, context) =>
      mapEvaluationBoundary(async () => {
        requireHumanWorkspaceAccess(context);
        return readCandidateSetOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          candidateSetId: input.candidateSetId,
          caller: context.caller,
          signal: context.signal,
        });
      }),

    'evaluation.candidate-set-select': (input, context) =>
      mapEvaluationBoundary(async () => {
        requireHumanWorkspaceAccess(context);
        return selectCandidateSetOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          candidateSetId: input.candidateSetId,
          caller: context.caller,
          actor: context.actorRef,
          requestId: input.requestId,
          choice: input.choice,
          note: input.note ?? null,
          signal: context.signal,
        });
      }),

    'evaluation.judgement-add': (input, context) =>
      mapEvaluationBoundary(async () => {
        requireHumanWorkspaceAccess(context);
        return addEvaluationJudgementOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          caller: context.caller,
          actor: context.actorRef,
          delivery: context.delivery === 'model' ? 'model' : 'human',
          requestId: input.requestId,
          judgement: input.judgement,
          signal: context.signal,
        });
      }),
  } satisfies FamilyImplementations<EvaluationOperations>;
}
