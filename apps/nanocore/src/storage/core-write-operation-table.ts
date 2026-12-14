import type {
  ControlWorkerCommand,
  NanoHostOwnerMutation,
} from './control-store-worker-protocol.js';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import type { CoreWriteCommitStageKind, DecisionCellRef } from './core-write-decision-word.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { CoreWriteOperationCommand } from './core-write-ports.js';
import type { ExactCloseIdentity } from './core-write-publication.js';
import type { CoreWriteOpeningRef } from './core-write-reader-entry.js';
import type {
  CurrentHostReadyFacts,
  HostTenureBinding,
  HostTenureCheckResult,
} from './core-write-tenure.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type { ControlNanoHostDesiredObjectsInput } from './nanohost-desired-objects-native.js';
import type { ControlRuntimeTargetInput } from './runtime-target-codecs.js';

/** Database owner category declared per operation in the single operation table (A-P1). */
export type CoreWriteOperationOwnerKind =
  | 'core'
  | 'workspace'
  | 'nanohost'
  | 'app'
  | 'user'
  | 'communication'
  | 'worker-host';

/** Decision structure declared per operation in the single operation table (A-P1). */
export type CoreWriteDecisionMode = 'single-stage' | 'multi-stage' | 'lifecycle-permit';

/** Durable recovery evidence kind declared per operation in the single operation table (A-P1, A-P5). */
export type CoreWriteEvidenceKind =
  | 'durable-receipt'
  | 'immutable-original-record'
  | 'audit-only'
  | 'none-unknown-only';

/**
 * Exhaustive permission taxonomy over the real mutation union (A-P3, B-P3).
 * - `'live-host-action'`: live Host session action checked against Ready/deployment/Epoch/generation + Main live connection.
 * - `'worker-control'`: Worker-shim heartbeat, record, and final-status authenticated by Worker lineage, admitted binding, lease, and sequence (never a Host HTTP/2 connection).
 * - `'original-connection-close'`: one exact close occurrence carrying the original connection identity as evidence (permitted even after live-session revocation).
 * - `'original-record-or-allocation'`: Core-side durable update/withdrawal on an already-admitted record/allocation pinned to its target.
 * - `'lifecycle-stage-permit'`: irreversible lifecycle step (open probe, authorized create, migration, close, checkpoint, reclaim, policy transition) requiring an explicit stage permit.
 * - `'no-host'`: explicitly declares that no Host authority applies.
 */
export type CoreWritePermissionKind =
  | 'live-host-action'
  | 'worker-control'
  | 'original-connection-close'
  | 'original-record-or-allocation'
  | 'lifecycle-stage-permit'
  | 'no-host';

/** Explicit stage permit kinds required for irreversible lifecycle boundaries (A-P3, D10, Static Rule 4). */
export type CoreWriteStagePermitKind =
  | 'open-probe'
  | 'authorized-create'
  | 'migration'
  | 'close'
  | 'checkpoint'
  | 'reclaim'
  | 'policy-transition'
  | 'app-file-replace';

/**
 * Explicit stage permit required before any irreversible lifecycle boundary may execute (A-P3, D10).
 * No fallback to a generic first cell and no migration without its explicit `'migration'` permit.
 */
export interface CoreWriteStagePermit<
  Kind extends CoreWriteStagePermitKind = CoreWriteStagePermitKind,
> {
  readonly permitKind: Kind;
  readonly databaseKey: string;
  readonly openingGeneration: OpeningGeneration;
  readonly originalKey: CoreWriteOriginalKey;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
}

/**
 * Exhaustive mutation key union derived DIRECTLY from the real TypeScript command & mutation unions
 * (A-P3, B-P3, Static Rule 3). Adding any new `ControlWorkerCommand`, `ControlCoreJournalInput`,
 * `ControlNanoHostDesiredObjectsInput`, `NanoHostOwnerMutation`, or `ControlRuntimeTargetInput`
 * member causes a compile error on `CoreWritePermissionTable` until explicitly classified.
 */
export type CoreWriteTopLevelMutationKey = Exclude<
  ControlWorkerCommand['operation'],
  'core-journal' | 'nanohost-owner'
>;

export type CoreWriteJournalMutationKey =
  | `core-journal.${Exclude<ControlCoreJournalInput['kind'], 'host-desired-objects'>}`
  | `core-journal.host-desired-objects.${ControlNanoHostDesiredObjectsInput['kind']}`;

export type CoreWriteNanoHostOwnerMutationKey =
  | `nanohost-owner.${Exclude<NanoHostOwnerMutation['kind'], 'runtime-target'>}`
  | `nanohost-owner.runtime-target.${ControlRuntimeTargetInput['kind']}`;

export type CoreWriteMutationKey =
  | CoreWriteTopLevelMutationKey
  | CoreWriteJournalMutationKey
  | CoreWriteNanoHostOwnerMutationKey;

/** Maps each `CoreWriteMutationKey` to its concrete runtime payload shape for exact target extraction. */
export type CoreWriteMutationPayloadForKey<K extends CoreWriteMutationKey> =
  K extends CoreWriteTopLevelMutationKey
    ? CoreWriteOperationCommand<K>
    : K extends `core-journal.host-desired-objects.${infer SubKind}`
      ? Extract<ControlNanoHostDesiredObjectsInput, { readonly kind: SubKind }>
      : K extends `core-journal.${infer JournalKind}`
        ? Extract<ControlCoreJournalInput, { readonly kind: JournalKind }>
        : K extends `nanohost-owner.runtime-target.${infer TargetKind}`
          ? Extract<ControlRuntimeTargetInput, { readonly kind: TargetKind }>
          : K extends `nanohost-owner.${infer OwnerKind}`
            ? Extract<NanoHostOwnerMutation, { readonly kind: OwnerKind }>
            : never;

/** Authenticated Worker-control evidence verified in-transaction for `'worker-control'` writes (A-P3, D12). */
export interface WorkerControlPermissionEvidence {
  readonly attemptId: string;
  readonly sandboxBindingRef: string;
  readonly tokenHash: string;
  readonly sequence: number;
  readonly admittedTargetId: string;
}

/** In-transaction evaluation context passed to a mutation's permission predicate (A-P3). */
export interface CoreWritePermissionEvalContext<K extends CoreWriteMutationKey> {
  readonly key: K;
  readonly mutation: CoreWriteMutationPayloadForKey<K>;
  readonly extractedTargetId: string | null;
  readonly originalKey: CoreWriteOriginalKey;
  readonly expectedTenure: HostTenureBinding | null;
  readonly currentReady: CurrentHostReadyFacts | null;
  readonly workerControlEvidence: WorkerControlPermissionEvidence | null;
  readonly closeIdentity: ExactCloseIdentity | null;
  readonly stagePermit: CoreWriteStagePermit | null;
}

/** Permission verdict returned by the exhaustive permission table. */
export type CoreWritePermissionVerdict =
  | HostTenureCheckResult
  | {
      readonly ok: false;
      readonly code:
        | 'worker_binding_mismatch'
        | 'worker_sequence_rejected'
        | 'close_occurrence_mismatch'
        | 'missing_stage_permit';
      readonly reason: string;
    };

/** Per-mutation permission specification (target extracted strictly from mutation payload — no `expected.targetId` fallback). */
export interface CoreWritePermissionDefinition<K extends CoreWriteMutationKey> {
  readonly permissionKind: CoreWritePermissionKind;
  readonly requiredStagePermit?: CoreWriteStagePermitKind | undefined;
  readonly selectTarget: (mutation: CoreWriteMutationPayloadForKey<K>) => string | null;
  readonly evaluate: (context: CoreWritePermissionEvalContext<K>) => CoreWritePermissionVerdict;
}

/**
 * Compile-time exhaustive permission definition table over EVERY mutation in the union (A-P3, Static Rule 3).
 * No default permission is permitted; omitting any mutation key fails typecheck.
 */
export type CoreWritePermissionTable = {
  readonly [K in CoreWriteMutationKey]: CoreWritePermissionDefinition<K>;
};

/** Single operation descriptor in the operation table (A-P1). */
export interface CoreWriteOperationSpec<Op extends ControlWorkerCommand['operation']> {
  readonly operation: Op;
  readonly owner: CoreWriteOperationOwnerKind;
  readonly defaultPermissionKind: CoreWritePermissionKind;
  readonly decisionMode: CoreWriteDecisionMode;
  readonly stages: readonly CoreWriteCommitStageKind[];
  readonly evidenceKind: CoreWriteEvidenceKind;
  readonly defaultBudgetMs: number;
  readonly describeInput?: (command: CoreWriteOperationCommand<Op>) => string;
}

/** Compile-time exhaustive operation table over EVERY `ControlWorkerCommand['operation']` (A-P1). */
export type CoreWriteOperationTable = {
  readonly [Op in ControlWorkerCommand['operation']]: CoreWriteOperationSpec<Op>;
};

/**
 * Private immutable envelope produced by the sole public entry wrapper before any `await` (A-P1, Static Rule 1).
 * Derives the wire command, original key, tenure reference, input digest, and deadline from ONE frozen copy.
 */
export interface FrozenEntryEnvelope<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> {
  readonly operation: Op;
  readonly mutationKey: CoreWriteMutationKey;
  readonly opening: CoreWriteOpeningRef;
  readonly command: Readonly<CoreWriteOperationCommand<Op>>;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly closeIdentity: ExactCloseIdentity | null;
  readonly stagePermit: CoreWriteStagePermit | null;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/** Public entry wrapper input before synchronous plain-data copy and freeze (A-P1). */
export interface CoreWriteEntryInput<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> {
  readonly operation: Op;
  readonly opening: CoreWriteOpeningRef;
  readonly rawCommand: CoreWriteOperationCommand<Op>;
  readonly rawOriginalKey?: CoreWriteOriginalKey | undefined;
  readonly rawExpectedTenure?: HostTenureBinding | null | undefined;
  readonly rawCloseIdentity?: ExactCloseIdentity | null | undefined;
  readonly rawStagePermit?: CoreWriteStagePermit | null | undefined;
  readonly rawDeadline?: AbsoluteMonotonicDeadline | undefined;
}

/** Single entry wrapper contract enforced across all public write entries (A-P1, Static Rule 1). */
export interface CoreWriteEntryWrapper {
  freeze<Op extends ControlWorkerCommand['operation']>(
    input: CoreWriteEntryInput<Op>
  ): FrozenEntryEnvelope<Op>;
}

/** Resolves a concrete `ControlWorkerCommand` to its exact exhaustive `CoreWriteMutationKey` (F2). */
export function resolveCoreWriteMutationKey(_command: ControlWorkerCommand): CoreWriteMutationKey {
  throw new Error('not built');
}

/** Single synchronous entry freeze stub (implemented in F1). */
export function freezeEntryInput<Op extends ControlWorkerCommand['operation']>(
  _input: CoreWriteEntryInput<Op>
): FrozenEntryEnvelope<Op> {
  throw new Error('not built');
}
