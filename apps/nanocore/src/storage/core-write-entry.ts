import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlWorkerCommand, ControlWorkerReply } from './control-store-worker-protocol.js';
import {
  computeCanonicalOperationDigest,
  type FrozenCoreWriteCommand,
  isFrozenCoreWriteCommand,
} from './core-write-command.js';
import { readDecisionWord } from './core-write-decision-word.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  narrowDeadline,
  nowMonotonicMs,
} from './core-write-time.js';

type SuccessReply = Extract<ControlWorkerReply, { status: 'ok' }>;

export interface SealedEntryDispatchOptions {
  readonly materialParts?: readonly (string | Uint8Array)[] | undefined;
  readonly target?: unknown;
  readonly recovery?: unknown;
  readonly preparedCapacity?: readonly unknown[] | undefined;
  readonly schemaApplicationFacts?: unknown;
  readonly publicationGuard?: unknown;
  readonly schedulerWorkspaceId?: string | undefined;
  readonly callOptions?:
    | {
        readonly signal?: AbortSignal | undefined;
        readonly deadline?: AbsoluteMonotonicDeadline | undefined;
        readonly originalKey?:
          | { readonly kind: string; readonly scope: string; readonly key: string }
          | undefined;
        readonly expectedTenure?: unknown;
        readonly decisionCell?: Parameters<typeof readDecisionWord>[0] | undefined;
        readonly stagePlan?:
          | {
              readonly stages: readonly { readonly cell: Parameters<typeof readDecisionWord>[0] }[];
            }
          | null
          | undefined;
        readonly stagePermit?:
          | {
              readonly deadline?: AbsoluteMonotonicDeadline | undefined;
              readonly decisionCell?: Parameters<typeof readDecisionWord>[0] | undefined;
            }
          | undefined;
        readonly onFinalAck?: unknown;
        readonly internalReattachOpen?: boolean | undefined;
      }
    | undefined;
}

export type SealedEntryFrozenInput = {
  readonly kind: 'frozen';
  readonly frozenCommand: FrozenCoreWriteCommand;
  readonly nanoHostPeers?:
    | Extract<ControlWorkerCommand, { readonly operation: 'vault' }>['nanoHostPeers']
    | undefined;
};

export interface SealedCoreWriteEntryHost<
  Target,
  Recovery,
  Reservation,
  SchemaFacts,
  PubGuard,
  CallOpts,
> {
  readonly dispatchSealedAttempt: (
    commandOrFrozen: ControlWorkerCommand | SealedEntryFrozenInput,
    materialParts?: readonly (string | Uint8Array)[],
    target?: Target,
    recovery?: Recovery,
    preparedCapacity?: readonly Reservation[],
    schemaApplicationFacts?: SchemaFacts,
    publicationGuard?: PubGuard,
    schedulerWorkspaceId?: string,
    callOptions?: CallOpts
  ) => Promise<SuccessReply>;
}

export interface SealedCoreWriteEntry<
  Target,
  Recovery,
  Reservation,
  SchemaFacts,
  PubGuard,
  CallOpts,
> {
  /** Executes a typed control-store operation through the sole sealed entry (R1). */
  execute(
    command: ControlWorkerCommand | SealedEntryFrozenInput,
    materialParts?: readonly (string | Uint8Array)[],
    target?: Target,
    recovery?: Recovery,
    preparedCapacity?: readonly Reservation[],
    schemaApplicationFacts?: SchemaFacts,
    publicationGuard?: PubGuard,
    schedulerWorkspaceId?: string,
    callOptions?: CallOpts
  ): Promise<SuccessReply>;
  /** Executes an entry-frozen command through the same sealed entry (R1). */
  executeFrozen(frozenInput: SealedEntryFrozenInput, callOptions?: CallOpts): Promise<SuccessReply>;
}

/**
 * Sole sealed Main-thread write entry (R1, R2, R5).
 * Enforces single-source revocation precedence (never letting a second stagePlan override a
 * revoked decisionCell), enforces stage-permit deadline narrowing, validates frozen command
 * identity, and routes every typed operation through the single private worker dispatch path.
 */
export function createSealedCoreWriteEntry<
  Target,
  Recovery,
  Reservation,
  SchemaFacts,
  PubGuard,
  CallOpts extends SealedEntryDispatchOptions['callOptions'],
>(
  host: SealedCoreWriteEntryHost<Target, Recovery, Reservation, SchemaFacts, PubGuard, CallOpts>
): SealedCoreWriteEntry<Target, Recovery, Reservation, SchemaFacts, PubGuard, CallOpts> {
  const validateControlConsistency = (
    commandOrFrozen: ControlWorkerCommand | SealedEntryFrozenInput,
    callOptions?: CallOpts
  ): void => {
    const frozen = 'frozenCommand' in commandOrFrozen ? commandOrFrozen.frozenCommand : undefined;
    if (frozen && !isFrozenCoreWriteCommand(frozen)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    // RA13: A revoked primary decisionCell can NEVER be replaced by a second stagePlan.
    const primaryCell = frozen?.decisionCell ?? callOptions?.decisionCell;
    if (primaryCell && readDecisionWord(primaryCell).state === 'REVOKED') {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    // RA18: A stagePermit deadline governs execution; an expired stagePermit must never execute.
    const permitDeadline = callOptions?.stagePermit?.deadline;
    if (permitDeadline) {
      const effective = callOptions?.deadline
        ? narrowDeadline(callOptions.deadline, permitDeadline)
        : permitDeadline;
      if (!hasRemainingTime(effective, nowMonotonicMs())) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
    }
    const permitCell = callOptions?.stagePermit?.decisionCell;
    if (permitCell && readDecisionWord(permitCell).state === 'REVOKED') {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
  };

  const execute: SealedCoreWriteEntry<
    Target,
    Recovery,
    Reservation,
    SchemaFacts,
    PubGuard,
    CallOpts
  >['execute'] = (
    commandOrFrozen,
    materialParts,
    target,
    recovery,
    preparedCapacity,
    schemaApplicationFacts,
    publicationGuard,
    schedulerWorkspaceId,
    callOptions
  ) => {
    try {
      validateControlConsistency(commandOrFrozen, callOptions);
    } catch (error) {
      return Promise.reject(error);
    }
    return host.dispatchSealedAttempt(
      commandOrFrozen,
      materialParts,
      target,
      recovery,
      preparedCapacity,
      schemaApplicationFacts,
      publicationGuard,
      schedulerWorkspaceId,
      callOptions
    );
  };

  const executeFrozen: SealedCoreWriteEntry<
    Target,
    Recovery,
    Reservation,
    SchemaFacts,
    PubGuard,
    CallOpts
  >['executeFrozen'] = (frozenInput, callOptions) =>
    execute(
      frozenInput,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      callOptions
    );

  return Object.freeze({ execute, executeFrozen });
}

export { computeCanonicalOperationDigest };
