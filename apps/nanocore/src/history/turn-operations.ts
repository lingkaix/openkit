import type {
  GOVERNANCE_OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
  TURN_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import type { Turn } from '@openkit/protocol';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import { listEvidenceBundles, listRuntimeEvidence } from './evidence-bundle-reads.js';
import { getChildActivity } from './turn-observations.js';
import { getTurn, type WorkspaceHistoryScope, workspaceHistory } from './work-history.js';

/** What Execution knows about a Turn that History does not store. */
export interface TurnExecutionFacts {
  readonly contextPackageDigest: string | null;
  /** The Worker image that this Turn prepares, and the Turn itself, both from one storage read. */
  readonly prepared?: {
    readonly turn: Turn;
    readonly preparation: NonNullable<OperationOutput<'turn.read'>['preparation']>;
  };
  readonly startWait?: OperationOutput<'turn.read'>['startWait'];
  readonly sandboxDrain?: OperationOutput<'turn.read'>['sandboxDrain'];
  readonly resultStorage?: OperationOutput<'turn.read'>['resultStorage'];
  /** Present only for a caller who may read the Workspace now. */
  readonly toolServersNotSupplied?: OperationOutput<'turn.read'>['toolServersNotSupplied'];
  readonly deliveredFiles?: OperationOutput<'turn.read'>['deliveredFiles'];
}

export type ReadTurnExecutionFacts = (
  input: OperationInput<'turn.read'>,
  context: AdmittedOperationContext,
  found?: Turn
) => Promise<TurnExecutionFacts>;

type TurnFamily = Pick<
  FamilyImplementations<
    typeof TURN_OPERATION_DEFINITIONS & typeof GOVERNANCE_OPERATION_DEFINITIONS
  >,
  'turn.read' | 'evidence.bundle-list' | 'evidence.runtime-list'
>;

/** Reports a missing record and one that this caller may not see in the same way. */
export async function foundRecord<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError)
      throw new OperationError('not_found', error.message, 404, { cause: error });
    throw error;
  }
}

/** Reads one Turn and the evidence that Turns left behind. */
export function createTurnOperations(
  dataRoot: string,
  readExecutionFacts: ReadTurnExecutionFacts = async () => ({ contextPackageDigest: null })
): TurnFamily {
  const historyOf = (
    workspaceId: string,
    context: AdmittedOperationContext
  ): WorkspaceHistoryScope => ({
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  });
  return {
    'turn.read': async (input, context) => {
      const scope = historyOf(input.workspaceId, context);
      const found = await foundRecord(getTurn(scope, input.turnId));
      if (found.threadId !== input.threadId)
        throw new OperationError('not_found', `Turn not found: ${input.turnId}`, 404);
      const {
        contextPackageDigest,
        prepared,
        startWait,
        sandboxDrain,
        resultStorage,
        toolServersNotSupplied,
        deliveredFiles,
      } = await readExecutionFacts(input, context, found);
      // The Turn can end after the first read. The one that belongs to the preparation is the answer.
      const turn = prepared?.turn ?? found;
      const childActivity =
        turn.agentId && !turn.internalExecution ? await getChildActivity(scope, turn.id) : null;
      return {
        ...projectProductTurn(turn),
        ...(childActivity ? { childActivity } : {}),
        contextPackageDigest,
        ...(prepared ? { preparation: prepared.preparation } : {}),
        ...(startWait && !turn.completedAt && turn.status === 'pending' ? { startWait } : {}),
        ...(sandboxDrain && !turn.completedAt ? { sandboxDrain } : {}),
        ...(resultStorage && !turn.completedAt ? { resultStorage } : {}),
        ...(toolServersNotSupplied ? { toolServersNotSupplied } : {}),
        ...(deliveredFiles ? { deliveredFiles } : {}),
      };
    },
    'evidence.bundle-list': async ({ workspaceId }, context) => ({
      workspaceId,
      evidenceBundles: await listEvidenceBundles(historyOf(workspaceId, context)),
    }),
    'evidence.runtime-list': async ({ workspaceId }, context) => ({
      workspaceId,
      runtimeEvidence: await listRuntimeEvidence(historyOf(workspaceId, context)),
    }),
  };
}
