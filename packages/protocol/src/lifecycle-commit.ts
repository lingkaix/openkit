import {
  type CoreObjectContract,
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
  type LifecycleEdgeContract,
  type LifecycleEdgeId,
  requireLifecycleEdgeContract,
} from './lifecycle-contract.js';

export type LifecycleGateRefusalCode =
  | 'invalid_original_key'
  | 'owner_mismatch'
  | 'unknown_edge'
  | 'state_mismatch'
  | 'terminal_state'
  | 'revision_conflict'
  | 'generation_conflict'
  | 'authority_denied';

/** Fail-closed boundary refusal naming the owning module and the violated precondition. */
export class LifecycleGateError extends Error {
  public constructor(
    public readonly ownerModule: CoreOwnerModuleId,
    public readonly object: CoreObjectName,
    public readonly code: LifecycleGateRefusalCode,
    message: string
  ) {
    super(`[${ownerModule}:${object}] ${message}`);
    this.name = 'LifecycleGateError';
  }
}

export interface LifecycleGateInput {
  readonly ownerModule: CoreOwnerModuleId;
  readonly object: CoreObjectName;
  readonly edgeId: LifecycleEdgeId | string;
  readonly originalKey: string;
  readonly currentState: string;
  readonly nextState: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly expectedGeneration?: number | string;
  readonly actualGeneration?: number | string;
  readonly liveAuthority?: boolean;
}

export interface ObjectFactGateInput {
  readonly ownerModule: CoreOwnerModuleId;
  readonly object: CoreObjectName;
  readonly originalKey: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly expectedGeneration?: number | string;
  readonly actualGeneration?: number | string;
  readonly liveAuthority?: boolean;
}

export interface VerifiedLifecycleGate {
  readonly objectContract: CoreObjectContract;
  readonly edge: LifecycleEdgeContract;
  readonly originalKey: string;
}

/**
 * Verifies the precondition gate for one directed lifecycle edge against the frozen 70-edge v3.1 table:
 * original key, single module-map owner, valid non-terminal source/target edge, revision/generation, and live authority.
 */
export function verifyLifecycleGate(input: LifecycleGateInput): VerifiedLifecycleGate {
  const objectContract = getCoreObjectContract(input.object);
  if (typeof input.originalKey !== 'string' || input.originalKey.trim().length === 0) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'invalid_original_key',
      'Original key is required.'
    );
  }
  if (input.ownerModule !== objectContract.ownerModule) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'owner_mismatch',
      `Module ${input.ownerModule} cannot write ${input.object}; single writer is ${objectContract.ownerModule}.`
    );
  }
  let edge: LifecycleEdgeContract;
  try {
    edge = requireLifecycleEdgeContract(input.edgeId);
  } catch {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'unknown_edge',
      `Transition edge ${input.edgeId} does not exist in v3.1.`
    );
  }
  if (edge.object !== input.object) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'unknown_edge',
      `Transition edge ${edge.id} belongs to ${edge.object}, not ${input.object}.`
    );
  }
  if (objectContract.terminal.includes(input.currentState)) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'terminal_state',
      `Cannot transition ${input.object} from terminal state ${input.currentState}.`
    );
  }
  if (input.currentState !== edge.from || input.nextState !== edge.to) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'state_mismatch',
      `Edge ${edge.id} requires ${edge.from} -> ${edge.to}, received ${input.currentState} -> ${input.nextState}.`
    );
  }
  if (
    input.expectedRevision !== undefined &&
    input.actualRevision !== undefined &&
    input.expectedRevision !== input.actualRevision
  ) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'revision_conflict',
      `Revision mismatch for ${input.originalKey}: expected ${input.expectedRevision}, found ${input.actualRevision}.`
    );
  }
  if (
    input.expectedGeneration !== undefined &&
    input.actualGeneration !== undefined &&
    input.expectedGeneration !== input.actualGeneration
  ) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'generation_conflict',
      `Generation mismatch for ${input.originalKey}: expected ${String(input.expectedGeneration)}, found ${String(input.actualGeneration)}.`
    );
  }
  if (input.liveAuthority === false) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'authority_denied',
      `Live authority denied for ${input.object} edge ${edge.id} on ${input.originalKey}.`
    );
  }
  return {
    objectContract,
    edge,
    originalKey: input.originalKey,
  };
}

/**
 * Verifies the single-owner precondition gate for initial creation or non-lifecycle object writes
 * (Thread, Delta, Blob, Artifact, KnowledgePage, Membership, Policy, VaultSecret, or initial row birth).
 */
export function verifyObjectFactGate(input: ObjectFactGateInput): CoreObjectContract {
  const objectContract = getCoreObjectContract(input.object);
  if (typeof input.originalKey !== 'string' || input.originalKey.trim().length === 0) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'invalid_original_key',
      'Original key is required.'
    );
  }
  if (input.ownerModule !== objectContract.ownerModule) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'owner_mismatch',
      `Module ${input.ownerModule} cannot write ${input.object}; single writer is ${objectContract.ownerModule}.`
    );
  }
  if (
    input.expectedRevision !== undefined &&
    input.actualRevision !== undefined &&
    input.expectedRevision !== input.actualRevision
  ) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'revision_conflict',
      `Revision mismatch for ${input.originalKey}: expected ${input.expectedRevision}, found ${input.actualRevision}.`
    );
  }
  if (
    input.expectedGeneration !== undefined &&
    input.actualGeneration !== undefined &&
    input.expectedGeneration !== input.actualGeneration
  ) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'generation_conflict',
      `Generation mismatch for ${input.originalKey}: expected ${String(input.expectedGeneration)}, found ${String(input.actualGeneration)}.`
    );
  }
  if (input.liveAuthority === false) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'authority_denied',
      `Live authority denied for ${input.object} write on ${input.originalKey}.`
    );
  }
  return objectContract;
}

/** Bundle committed inside one single-file FULL transaction. */
export interface DurableCommitEnvelope<TState, TIntent = unknown, TReceipt = unknown> {
  readonly originalKey: string;
  readonly state: TState;
  readonly originalIntent: TIntent;
  readonly receipt: TReceipt;
}

/** Three-valued original-key readback after an unknown worker or transport post (L0 / P1 / P2). */
export type OriginalKeyReadback<TCommitted> =
  | { readonly kind: 'committed'; readonly value: TCommitted }
  | { readonly kind: 'verified_absent' }
  | { readonly kind: 'read_failed'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly holdExit: string };

export type CommitOutcome<TCommitted, TEffectResult = void> =
  | {
      readonly status: 'committed';
      readonly recoveredByReadback: boolean;
      readonly committed: TCommitted;
      readonly effectResult?: TEffectResult;
    }
  | {
      readonly status: 'not_committed';
      readonly originalKey: string;
    }
  | {
      readonly status: 'held_unknown';
      readonly originalKey: string;
      readonly reason: string;
    };

/**
 * Single commit path for durable state transitions:
 * 1. Check the gate (original key, owner module, 70-edge transition or object fact, revision/generation, live authority).
 * 2. Commit state + original intent + receipt/audit in one transaction.
 * 3. If the post ends with an unknown result, read back by the original key before deciding recovery vs hold.
 * 4. Run any external effect strictly after durable commit, never while holding a SQL transaction.
 */
export async function executeSingleCommitPath<
  TCommitted extends DurableCommitEnvelope<unknown, unknown, unknown>,
  TEffectResult = void,
>(options: {
  readonly gate:
    | ({ readonly kind: 'edge' } & LifecycleGateInput)
    | ({ readonly kind: 'fact' } & ObjectFactGateInput);
  readonly commitTransaction: () => Promise<TCommitted> | TCommitted;
  readonly isUnknownPostError?: (error: unknown) => boolean;
  readonly readBackByOriginalKey?: (
    originalKey: string
  ) => Promise<OriginalKeyReadback<TCommitted>> | OriginalKeyReadback<TCommitted>;
  readonly afterCommitEffect?: (
    committed: TCommitted,
    recoveredByReadback: boolean
  ) => Promise<TEffectResult> | TEffectResult;
}): Promise<CommitOutcome<TCommitted, TEffectResult>> {
  if (options.gate.kind === 'edge') {
    verifyLifecycleGate(options.gate);
  } else {
    verifyObjectFactGate(options.gate);
  }

  let committed: TCommitted;
  let recoveredByReadback = false;
  try {
    committed = await options.commitTransaction();
  } catch (error) {
    if (!options.isUnknownPostError?.(error) || !options.readBackByOriginalKey) {
      throw error;
    }
    const readback = await options.readBackByOriginalKey(options.gate.originalKey);
    if (readback.kind === 'committed') {
      committed = readback.value;
      recoveredByReadback = true;
    } else if (readback.kind === 'verified_absent') {
      return {
        status: 'not_committed',
        originalKey: options.gate.originalKey,
      };
    } else if (readback.kind === 'read_failed') {
      return {
        status: 'held_unknown',
        originalKey: options.gate.originalKey,
        reason: `read_failed:${readback.reason}`,
      };
    } else {
      return {
        status: 'held_unknown',
        originalKey: options.gate.originalKey,
        reason: `unknown:${readback.holdExit}`,
      };
    }
  }

  if (options.afterCommitEffect) {
    const effectResult = await options.afterCommitEffect(committed, recoveredByReadback);
    return {
      status: 'committed',
      recoveredByReadback,
      committed,
      effectResult,
    };
  }

  return {
    status: 'committed',
    recoveredByReadback,
    committed,
  };
}

export interface HostLossTransactionEvent<DbHandle = unknown> {
  readonly db: DbHandle;
  readonly targetId: string;
  readonly lostPhysicalEpoch: string | null;
  readonly observedAt: string;
}

type HostLossCommitHook = (event: HostLossTransactionEvent<unknown>) => void;

let registeredHostLossHook: HostLossCommitHook | null = null;

/** Registers the Execution owner's atomic Sandbox quarantine hook for Host H1/H3/H4 transactions. */
export function registerHostLossCommitHook<DbHandle>(
  hook: (event: HostLossTransactionEvent<DbHandle>) => void
): void {
  registeredHostLossHook = hook as HostLossCommitHook;
}

/** Invokes the registered Execution Sandbox quarantine hook inside the active Host H1/H3/H4 transaction. */
export function notifyHostLossInTransaction<DbHandle>(
  event: HostLossTransactionEvent<DbHandle>
): void {
  registeredHostLossHook?.(event);
}
