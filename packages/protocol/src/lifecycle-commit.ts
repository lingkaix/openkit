import {
  type CoreObjectContract,
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
  type LifecycleEdgeContract,
  type LifecycleEdgeId,
  requireLifecycleEdgeContract,
} from './lifecycle-contract.js';

export type LifecycleGateErrorCode =
  | 'invalid_original_key'
  | 'owner_mismatch'
  | 'object_mismatch'
  | 'state_mismatch'
  | 'terminal_state_immutable'
  | 'missing_version_evidence'
  | 'revision_conflict'
  | 'generation_conflict'
  | 'authority_denied';

/** Structured refusal thrown when a lifecycle precondition gate fails before durable commit. */
export class LifecycleGateError extends Error {
  public constructor(
    public readonly ownerModule: CoreOwnerModuleId,
    public readonly object: CoreObjectName,
    public readonly code: LifecycleGateErrorCode,
    message: string,
    public readonly edgeId?: LifecycleEdgeId
  ) {
    super(message);
    this.name = 'LifecycleGateError';
  }
}

/**
 * Required version evidence read inside the deciding single-file transaction before any durable write.
 * The gate fails closed when expected or actual evidence is missing or does not match.
 */
export type LifecycleVersionEvidence =
  | {
      readonly kind: 'initial';
      readonly existingRowPresent: boolean;
    }
  | {
      readonly kind: 'revision';
      readonly expected: number;
      readonly actual: number | null | undefined;
    }
  | {
      readonly kind: 'generation';
      readonly expected: number | string;
      readonly actual: number | string | null | undefined;
    };

/** Precondition gate input for one directed edge in the 70-edge transition table. */
export interface LifecycleGateInput {
  readonly ownerModule: CoreOwnerModuleId;
  readonly object: CoreObjectName;
  readonly edgeId: LifecycleEdgeId;
  readonly originalKey: string;
  readonly currentState: string;
  readonly nextState: string;
  readonly versionEvidence: LifecycleVersionEvidence;
  readonly liveAuthority: boolean;
}

/** Precondition gate input for initial creation or non-edge object fact mutations. */
export interface ObjectFactGateInput {
  readonly ownerModule: CoreOwnerModuleId;
  readonly object: CoreObjectName;
  readonly originalKey: string;
  readonly versionEvidence: LifecycleVersionEvidence;
  readonly liveAuthority: boolean;
}

export interface VerifiedLifecycleGate {
  readonly objectContract: CoreObjectContract;
  readonly edge: LifecycleEdgeContract;
  readonly originalKey: string;
}

function assertVersionEvidence(
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  originalKey: string,
  versionEvidence: LifecycleVersionEvidence | undefined,
  edgeId?: LifecycleEdgeId
): void {
  if (!versionEvidence || typeof versionEvidence !== 'object') {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'missing_version_evidence',
      `Missing version evidence for ${object} on ${originalKey}.`,
      edgeId
    );
  }
  switch (versionEvidence.kind) {
    case 'initial':
      if (typeof versionEvidence.existingRowPresent !== 'boolean') {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'missing_version_evidence',
          `Missing initial row-absence evidence for ${object} on ${originalKey}.`,
          edgeId
        );
      }
      if (versionEvidence.existingRowPresent) {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'revision_conflict',
          `Initial creation conflict for ${object} on ${originalKey}: row already exists.`,
          edgeId
        );
      }
      return;
    case 'revision':
      if (
        !Number.isSafeInteger(versionEvidence.expected) ||
        !Number.isSafeInteger(versionEvidence.actual)
      ) {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'missing_version_evidence',
          `Revision evidence missing for ${object} on ${originalKey}.`,
          edgeId
        );
      }
      if (versionEvidence.expected !== versionEvidence.actual) {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'revision_conflict',
          `Revision mismatch for ${originalKey}: expected ${versionEvidence.expected}, found ${versionEvidence.actual}.`,
          edgeId
        );
      }
      return;
    case 'generation':
      if (
        versionEvidence.expected === undefined ||
        versionEvidence.expected === null ||
        versionEvidence.actual === undefined ||
        versionEvidence.actual === null ||
        String(versionEvidence.expected).trim().length === 0 ||
        String(versionEvidence.actual).trim().length === 0 ||
        (typeof versionEvidence.expected === 'number' &&
          !Number.isSafeInteger(versionEvidence.expected)) ||
        (typeof versionEvidence.actual === 'number' &&
          !Number.isSafeInteger(versionEvidence.actual))
      ) {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'missing_version_evidence',
          `Generation evidence missing for ${object} on ${originalKey}.`,
          edgeId
        );
      }
      if (versionEvidence.expected !== versionEvidence.actual) {
        throw new LifecycleGateError(
          ownerModule,
          object,
          'generation_conflict',
          `Generation mismatch for ${originalKey}: expected ${String(versionEvidence.expected)}, found ${String(versionEvidence.actual)}.`,
          edgeId
        );
      }
      return;
  }
}

/**
 * Pure precondition gate for the frozen v3.1 lifecycle contract (P01).
 * Fails closed when original key, owner module, state, version evidence, or live authority is missing or invalid.
 */
export function verifyLifecycleGate(input: LifecycleGateInput): VerifiedLifecycleGate {
  const edge = requireLifecycleEdgeContract(input.edgeId);
  const objectContract = getCoreObjectContract(edge.object);

  if (typeof input.originalKey !== 'string' || input.originalKey.trim().length === 0) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'invalid_original_key',
      'Original key is required before committing a lifecycle transition.',
      edge.id
    );
  }
  if (input.object !== edge.object) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'object_mismatch',
      `Edge ${edge.id} belongs to ${edge.object}, not ${input.object}.`,
      edge.id
    );
  }
  if (input.ownerModule !== objectContract.ownerModule) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'owner_mismatch',
      `Module ${input.ownerModule} cannot write ${edge.object}; single writer is ${objectContract.ownerModule}.`,
      edge.id
    );
  }
  if (objectContract.terminal.includes(input.currentState)) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'terminal_state_immutable',
      `Terminal state ${edge.object}.${input.currentState} cannot transition via ${edge.id}.`,
      edge.id
    );
  }
  if (input.currentState !== edge.from || input.nextState !== edge.to) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'state_mismatch',
      `Edge ${edge.id} requires ${edge.from} -> ${edge.to}, received ${input.currentState} -> ${input.nextState}.`,
      edge.id
    );
  }
  assertVersionEvidence(
    objectContract.ownerModule,
    edge.object,
    input.originalKey,
    input.versionEvidence,
    edge.id
  );
  if (input.liveAuthority !== true) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      edge.object,
      'authority_denied',
      `Live authority evidence is missing or denied for ${edge.object} edge ${edge.id} on ${input.originalKey}.`,
      edge.id
    );
  }
  return {
    objectContract,
    edge,
    originalKey: input.originalKey,
  };
}

/**
 * Pure precondition gate for initial creation or non-edge object fact writes (P01).
 * Fails closed when original key, owner module, version evidence, or live authority is missing or invalid.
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
  assertVersionEvidence(
    objectContract.ownerModule,
    input.object,
    input.originalKey,
    input.versionEvidence
  );
  if (input.liveAuthority !== true) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      input.object,
      'authority_denied',
      `Live authority evidence is missing or denied for ${input.object} write on ${input.originalKey}.`
    );
  }
  return objectContract;
}

/** Three-valued original-key readback result after an unknown worker or transport post (L0 / P1 / P2). */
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
