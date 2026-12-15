import { commandInputHash } from './control-store-input.js';
import type {
  ControlCoreImageResult,
  ControlCoreJournalInput,
  ControlCoreNanoHostResultInput,
} from './core-journal-codecs.js';
import { freezeEntry } from './core-write-command.js';
import type { CoreWriteCommitStageKind, DecisionCellRef } from './core-write-decision-word.js';
import type { CoreWriteEntry } from './core-write-entry.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { ExactCloseIdentity } from './core-write-publication.js';
import type { CoreWriteOpeningRef } from './core-write-reader-entry.js';
import type {
  CurrentHostReadyFacts,
  HostTenureBinding,
  HostTenureCheckResult,
} from './core-write-tenure.js';
import { type AbsoluteMonotonicDeadline, deadlineFromTimeoutMs } from './core-write-time.js';
import type { ControlNanoHostDesiredObjectsInput } from './nanohost-desired-objects-codecs.js';
import type { ControlRuntimeTargetInput } from './runtime-target-codecs.js';

type ControlWorkerCommand = Parameters<CoreWriteEntry['execute']>[0];
type CoreWriteOperationCommand<Op extends ControlWorkerCommand['operation']> = Extract<
  ControlWorkerCommand,
  { readonly operation: Op }
>;
type NanoHostOwnerMutation = CoreWriteOperationCommand<'nanohost-owner'>['mutation'];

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

export type CoreWriteAllJournalInput =
  | ControlCoreJournalInput
  | ControlCoreImageResult
  | ControlCoreNanoHostResultInput;

export type CoreWriteJournalMutationKey =
  | `core-journal.${Exclude<CoreWriteAllJournalInput['kind'], 'host-desired-objects'>}`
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
        ? Extract<CoreWriteAllJournalInput, { readonly kind: JournalKind }>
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
export interface CoreWritePermissionEvalContext<
  K extends CoreWriteMutationKey = CoreWriteMutationKey,
> {
  readonly key: K;
  readonly mutation: unknown;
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
        | 'missing_tenure'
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
  readonly evaluate: (context: CoreWritePermissionEvalContext) => CoreWritePermissionVerdict;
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

/**
 * A-7: the receipt address of a desired-object mutation. Admission, advance and Sync use disjoint domains, so an advance
 * can never occupy an admission receipt and a caller cannot choose the domain. Main and the worker call this one function.
 */
export function deriveDesiredObjectOriginalKey(
  mutation:
    | ControlNanoHostDesiredObjectsInput
    | Extract<ControlCoreJournalInput, { kind: 'image-intent' }>
): CoreWriteOriginalKey {
  switch (mutation.kind) {
    case 'image-intent':
      return {
        kind: 'host-desired-object',
        scope: mutation.target.targetId,
        key: mutation.objectId,
      };
    case 'upsert':
      return mutation.object.want === 'run'
        ? { kind: 'host-desired-object', scope: mutation.targetId, key: mutation.object.id }
        : {
            kind: 'host-desired-object-advance',
            scope: mutation.targetId,
            key: JSON.stringify(['withdraw', mutation.object.id, mutation.object.want]),
          };
    case 'admit-sandbox-allocation':
      return {
        kind: 'host-desired-object',
        scope: mutation.targetId,
        key: mutation.spec.incarnationId,
      };
    case 'advance-want':
      return {
        kind: 'host-desired-object-advance',
        scope: mutation.targetId,
        key: JSON.stringify(['advance', mutation.objectId, mutation.advanceRequestId]),
      };
    case 'withdraw-core-sandbox-allocation':
      return {
        kind: 'host-desired-object-advance',
        scope: mutation.targetId,
        key: JSON.stringify(['allocation', mutation.createRequestId]),
      };
    case 'apply-sync':
      return {
        kind: 'revision',
        scope: mutation.targetId,
        key: `sync:${mutation.inventory.session.physicalEpoch}:${mutation.inventory.session.connectionGeneration}:${mutation.inventory.seq}`,
      };
  }
}

/** A-7: the operation-table receipt address of a command, when the table owns it. */
export function deriveTableOriginalKey(
  command: ControlWorkerCommand
): CoreWriteOriginalKey | undefined {
  if (command.operation === 'core-journal') {
    if (command.input.kind === 'image-intent') return deriveDesiredObjectOriginalKey(command.input);
    if (command.input.kind === 'host-desired-objects') {
      return deriveDesiredObjectOriginalKey(command.input.mutation);
    }
  }
  if (command.operation === 'nanohost-owner') {
    const mutation = command.mutation;
    if (mutation.kind === 'runtime-target-close') {
      return { kind: 'transport-occurrence', scope: mutation.targetId, key: mutation.occurrenceId };
    }
    if (mutation.kind === 'runtime-target') {
      const { input, occurrenceId } = mutation.input;
      if (input.kind === 'allocate' || input.kind === 'close') {
        return { kind: 'transport-occurrence', scope: input.targetId, key: occurrenceId };
      }
    }
  }
  return undefined;
}

function extractDirectTarget(mutation: unknown): string | null {
  if (mutation === null || typeof mutation !== 'object') return null;
  const record = mutation as Record<string, unknown>;
  if (typeof record.targetId === 'string' && record.targetId.length > 0) return record.targetId;
  const target = record.target;
  if (target !== null && typeof target === 'object') {
    const targetId = (target as Record<string, unknown>).targetId;
    if (typeof targetId === 'string' && targetId.length > 0) return targetId;
  }
  return null;
}

function noHostPermission<K extends CoreWriteMutationKey>(): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'no-host',
    selectTarget: () => null,
    evaluate: () => ({ ok: true }),
  };
}

function lifecycleStagePermission<K extends CoreWriteMutationKey>(
  requiredStagePermit: CoreWriteStagePermitKind
): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'lifecycle-stage-permit',
    requiredStagePermit,
    selectTarget: () => null,
    evaluate: ({ stagePermit }) =>
      stagePermit !== null && stagePermit.permitKind === requiredStagePermit
        ? { ok: true }
        : {
            ok: false,
            code: 'missing_stage_permit',
            reason: `Lifecycle operation requires an explicit "${requiredStagePermit}" stage permit.`,
          },
  };
}

function liveHostPermission<K extends CoreWriteMutationKey>(): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'live-host-action',
    selectTarget: (mutation) => extractDirectTarget(mutation),
    evaluate: ({ extractedTargetId, expectedTenure, currentReady }) => {
      if (!expectedTenure) {
        return {
          ok: false,
          code: 'missing_tenure',
          reason: 'Live Host mutation requires an authenticated HostTenureBinding.',
        };
      }
      if (extractedTargetId !== null && extractedTargetId !== expectedTenure.targetId) {
        return {
          ok: false,
          code: 'tenure_mismatch',
          reason: `Mutation target (${extractedTargetId}) disagrees with expected tenure target (${expectedTenure.targetId}).`,
        };
      }
      if (!currentReady || !currentReady.ready) {
        return {
          ok: false,
          code: 'target_not_ready',
          reason: `Host target ${expectedTenure.targetId} is not currently Ready.`,
        };
      }
      if (
        currentReady.targetId !== expectedTenure.targetId ||
        currentReady.deploymentId !== expectedTenure.deploymentId ||
        currentReady.identityId !== expectedTenure.identityId ||
        currentReady.physicalEpoch !== expectedTenure.physicalEpoch ||
        currentReady.connectionGeneration !== expectedTenure.connectionGeneration ||
        currentReady.activeConnectionId !== expectedTenure.connectionId
      ) {
        return {
          ok: false,
          code: 'tenure_mismatch',
          reason: `Host tenure mismatch for target ${expectedTenure.targetId}.`,
        };
      }
      return { ok: true };
    },
  };
}

function workerControlPermission<
  K extends CoreWriteMutationKey,
>(): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'worker-control',
    selectTarget: () => null,
    evaluate: ({ workerControlEvidence }) =>
      workerControlEvidence !== null
        ? { ok: true }
        : {
            ok: false,
            code: 'worker_binding_mismatch',
            reason: 'Worker-control mutation requires authenticated Worker binding evidence.',
          },
  };
}

/** One parsed close occurrence key (A-4). Allocation forms carry a generation only when the allocation had none to embed. */
export type CloseOccurrence =
  | {
      readonly form: 'session-close' | 'session-fence' | 'disconnected';
      readonly targetId: string;
      readonly generation: number;
      readonly id: string;
    }
  | {
      readonly form: 'close-disconnected' | 'close-allocated';
      readonly targetId: string;
      readonly generation: number | null;
      readonly id: string;
    };

const OCCURRENCE_PART = /^[^:]+$/;
const OCCURRENCE_GENERATION = /^(0|[1-9]\d*)$/;

/** Builds the transport allocation occurrence that an allocation close key embeds (A-4). */
export function formatAllocationOccurrenceKey(
  targetId: string,
  id: string,
  generation?: number
): string {
  return generation === undefined
    ? `allocate:${targetId}:${id}`
    : `allocate:${targetId}:${generation}:${id}`;
}

/** The one builder of close occurrence keys (A-4). */
export function formatCloseOccurrenceKey(occurrence: CloseOccurrence): string {
  switch (occurrence.form) {
    case 'session-close':
      return `session-close:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'disconnected':
      return `close-disconnected:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'session-fence':
      return `session-close:fence:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'close-disconnected':
    case 'close-allocated':
      return `${occurrence.form}:${formatAllocationOccurrenceKey(
        occurrence.targetId,
        occurrence.id,
        occurrence.generation ?? undefined
      )}`;
  }
}

/** The one parser of close occurrence keys (A-4). Any other shape is `null`, and the close is refused. */
export function parseCloseOccurrenceKey(key: string): CloseOccurrence | null {
  const parts = key.split(':');
  if (!parts.every((part) => OCCURRENCE_PART.test(part))) return null;
  const [head, ...rest] = parts;
  if (head === 'session-close' || (head === 'close-disconnected' && rest[0] !== 'allocate')) {
    const fenced = head === 'session-close' && rest[0] === 'fence';
    const tail = fenced ? rest.slice(1) : rest;
    if (tail.length !== 3 || !OCCURRENCE_GENERATION.test(tail[1]!)) return null;
    return {
      form:
        head === 'close-disconnected' ? 'disconnected' : fenced ? 'session-fence' : 'session-close',
      targetId: tail[0]!,
      generation: Number(tail[1]),
      id: tail[2]!,
    };
  }
  if ((head === 'close-disconnected' || head === 'close-allocated') && rest[0] === 'allocate') {
    const tail = rest.slice(1);
    if (tail.length === 2)
      return { form: head, targetId: tail[0]!, generation: null, id: tail[1]! };
    if (tail.length === 3 && OCCURRENCE_GENERATION.test(tail[1]!))
      return { form: head, targetId: tail[0]!, generation: Number(tail[1]), id: tail[2]! };
  }
  return null;
}

function originalConnectionClosePermission<
  K extends CoreWriteMutationKey,
>(): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'original-connection-close',
    selectTarget: (mutation) => extractDirectTarget(mutation),
    evaluate: ({ extractedTargetId, originalKey, closeIdentity, expectedTenure }) => {
      if (!closeIdentity) {
        return {
          ok: false,
          code: 'close_occurrence_mismatch',
          reason: 'Runtime target close requires an ExactCloseIdentity.',
        };
      }
      if (
        closeIdentity.originalOccurrenceKey.length === 0 ||
        !Number.isSafeInteger(closeIdentity.closedGeneration) ||
        closeIdentity.closedGeneration < 0 ||
        (expectedTenure !== null &&
          expectedTenure.connectionGeneration !== closeIdentity.closedGeneration)
      ) {
        return {
          ok: false,
          code: 'close_occurrence_mismatch',
          reason:
            'ExactCloseIdentity must carry a valid originalOccurrenceKey and closedGeneration.',
        };
      }
      if (
        extractedTargetId === null ||
        originalKey.kind !== 'transport-occurrence' ||
        originalKey.key !== closeIdentity.originalOccurrenceKey ||
        originalKey.scope !== extractedTargetId
      ) {
        return {
          ok: false,
          code: 'close_occurrence_mismatch',
          reason: `Close occurrence scope (${originalKey.scope}) does not match target (${extractedTargetId}).`,
        };
      }
      const parsed = parseCloseOccurrenceKey(closeIdentity.originalOccurrenceKey);
      if (
        parsed === null ||
        parsed.targetId !== extractedTargetId ||
        (parsed.generation !== null && parsed.generation !== closeIdentity.closedGeneration)
      ) {
        return {
          ok: false,
          code: 'close_occurrence_mismatch',
          reason: 'Close occurrence key does not name this target and generation.',
        };
      }
      return { ok: true };
    },
  };
}

function originalRecordPermission<
  K extends CoreWriteMutationKey,
>(): CoreWritePermissionDefinition<K> {
  return {
    permissionKind: 'original-record-or-allocation',
    selectTarget: (mutation) => extractDirectTarget(mutation),
    evaluate: ({ extractedTargetId, expectedTenure }) => {
      if (
        expectedTenure !== null &&
        extractedTargetId !== null &&
        extractedTargetId !== expectedTenure.targetId
      ) {
        return {
          ok: false,
          code: 'tenure_mismatch',
          reason: `Original record target (${extractedTargetId}) disagrees with expected target (${expectedTenure.targetId}).`,
        };
      }
      return { ok: true };
    },
  };
}

/**
 * Single compile-time exhaustive permission definition table covering EVERY member of
 * `CoreWriteMutationKey` with ZERO defaults and ZERO type assertions (A-P3, Static Rule A3).
 */
export const CORE_WRITE_PERMISSION_TABLE: CoreWritePermissionTable =
  Object.freeze<CoreWritePermissionTable>({
    'access-token-lifecycle': noHostPermission(),
    'access-token-verification': noHostPermission(),
    'admin-recovery': noHostPermission(),
    'app-kernel': noHostPermission(),
    'automation-scanner': noHostPermission(),
    'backend-session': originalRecordPermission(),
    'better-auth': noHostPermission(),
    'boot-audit': noHostPermission(),
    'bootstrap-consume': noHostPermission(),
    'bootstrap-ensure': noHostPermission(),
    capability: noHostPermission(),
    checkpoint: lifecycleStagePermission('checkpoint'),
    close: lifecycleStagePermission('close'),
    'communication-kernel': noHostPermission(),
    'communication-owner': noHostPermission(),
    'core-journal.containment-cancel': originalRecordPermission(),
    'core-journal.containment-check': originalRecordPermission(),
    'core-journal.containment-inspect': originalRecordPermission(),
    'core-journal.containment-outcome': originalRecordPermission(),
    'core-journal.containment-review': originalRecordPermission(),
    'core-journal.containment-settle': originalRecordPermission(),
    'core-journal.containment-stop': originalRecordPermission(),
    'core-journal.containment-stop-outcome': originalRecordPermission(),
    'core-journal.host-desired-objects.admit-sandbox-allocation': liveHostPermission(),
    'core-journal.host-desired-objects.advance-want': originalRecordPermission(),
    'core-journal.host-desired-objects.apply-sync': liveHostPermission(),
    'core-journal.host-desired-objects.upsert': liveHostPermission(),
    'core-journal.host-desired-objects.withdraw-core-sandbox-allocation':
      originalRecordPermission(),
    'core-journal.idle-delete-result': originalRecordPermission(),
    'core-journal.idle-delete-scope': originalRecordPermission(),
    'core-journal.idle-intent': originalRecordPermission(),
    'core-journal.idle-settle': originalRecordPermission(),
    'core-journal.image-abandon': originalRecordPermission(),
    'core-journal.image-intent': liveHostPermission(),
    'core-journal.image-result': originalRecordPermission(),
    'core-journal.read-original-allocation': originalRecordPermission(),
    'core-journal.read-original-create-workspace': originalRecordPermission(),
    'core-journal.read-original-stop-workspace': originalRecordPermission(),
    'core-journal.retirement-inspection-intent': originalRecordPermission(),
    'core-journal.retirement-inspection-result': originalRecordPermission(),
    'core-journal.retirement-inspection-scope': originalRecordPermission(),
    'core-journal.sandbox-release-refusal': originalRecordPermission(),
    'core-journal.sandbox-release-refusal-handoff': originalRecordPermission(),
    'core-journal.undelivered-refusal-successor': originalRecordPermission(),
    'core-sharing': noHostPermission(),
    'evaluation-candidate': noHostPermission(),
    event: noHostPermission(),
    'execution-attempt': noHostPermission(),
    'generative-presentation': noHostPermission(),
    goal: noHostPermission(),
    'harness-lifecycle': originalRecordPermission(),
    item: noHostPermission(),
    journal: noHostPermission(),
    'local-identity': noHostPermission(),
    material: noHostPermission(),
    'nanohost-epoch-kernel': originalRecordPermission(),
    'nanohost-first-submission': noHostPermission(),
    'nanohost-owner.backend-session': originalRecordPermission(),
    'nanohost-owner.backend-session-materialize': originalRecordPermission(),
    'nanohost-owner.begin-retirement': originalRecordPermission(),
    'nanohost-owner.cleanup-only-classification': originalRecordPermission(),
    'nanohost-owner.harness-idle-sandbox': originalRecordPermission(),
    'nanohost-owner.harness-lifecycle': originalRecordPermission(),
    'nanohost-owner.harness-turn-lifecycle': originalRecordPermission(),
    'nanohost-owner.prepared-image-result': originalRecordPermission(),
    'nanohost-owner.recovery-classification': originalRecordPermission(),
    'nanohost-owner.runtime-target-close': originalConnectionClosePermission(),
    'nanohost-owner.runtime-target.allocate': originalRecordPermission(),
    'nanohost-owner.runtime-target.close': originalConnectionClosePermission(),
    'nanohost-owner.runtime-target.fence': originalRecordPermission(),
    'nanohost-owner.runtime-target.lease-expired': originalRecordPermission(),
    'nanohost-owner.runtime-target.ready': originalRecordPermission(),
    'nanohost-owner.runtime-target.restart': originalRecordPermission(),
    'nanohost-owner.sandbox-release-refusal-detach': originalRecordPermission(),
    'nanohost-owner.sandbox-release-refusal-drain': originalRecordPermission(),
    'nanohost-owner.settle-invalidation': originalRecordPermission(),
    'nanohost-owner.stage-invalidation': originalRecordPermission(),
    'nanohost-owner.task-ingress-close': originalRecordPermission(),
    'nanohost-owner.transport': originalRecordPermission(),
    'nanohost-owner.undelivered-refusal-successor': originalRecordPermission(),
    'nanohost-owner.worker-image': originalRecordPermission(),
    'nanohost-owner.worker-storage-binding': originalRecordPermission(),
    'nanohost-owner.worker-storage-purge': originalRecordPermission(),
    'nanohost-terminal-release': noHostPermission(),
    'nanohost-transport': originalRecordPermission(),
    observation: noHostPermission(),
    open: lifecycleStagePermission('open-probe'),
    pending: noHostPermission(),
    'private-workspace': noHostPermission(),
    products: noHostPermission(),
    'project-cleanup': noHostPermission(),
    provenance: noHostPermission(),
    publication: noHostPermission(),
    reclaim: lifecycleStagePermission('reclaim'),
    'recovery-capture': noHostPermission(),
    'recovery-capture-pin': noHostPermission(),
    'recovery-cleanup': noHostPermission(),
    'recovery-history': noHostPermission(),
    'recovery-move-out': noHostPermission(),
    'recovery-safety': noHostPermission(),
    'recovery-seal': noHostPermission(),
    'recovery-source-reactivation': noHostPermission(),
    'recovery-target-preparation': noHostPermission(),
    'recovery-target-registration': noHostPermission(),
    'remote-mcp-audit': noHostPermission(),
    'repair-kernel': noHostPermission(),
    'resolved-agent-setup': noHostPermission(),
    review: noHostPermission(),
    'runtime-policy-publication': lifecycleStagePermission('policy-transition'),
    'runtime-target': originalRecordPermission(),
    'schema-application': noHostPermission(),
    'scoped-notebook-sql': noHostPermission(),
    'user-notebook-stage': noHostPermission(),
    'security-trigger': noHostPermission(),
    'server-admin-token-default': noHostPermission(),
    'server-work-kernel': noHostPermission(),
    'server-work-owner': noHostPermission(),
    shutdown: noHostPermission(),
    'shutdown-readers': noHostPermission(),
    'standalone-audit': noHostPermission(),
    terminal: noHostPermission(),
    'thread-read-membership': noHostPermission(),
    transition: noHostPermission(),
    vault: noHostPermission(),
    'worker-control-evidence': noHostPermission(),
    'worker-control-final-status': workerControlPermission(),
    'worker-control-heartbeat': workerControlPermission(),
    'worker-control-record': workerControlPermission(),
    'worker-image': originalRecordPermission(),
    'worker-storage-binding': originalRecordPermission(),
    'workspace-apply-plan': noHostPermission(),
    'workspace-backend-handoff': noHostPermission(),
    'workspace-baseline': noHostPermission(),
    'workspace-capture': noHostPermission(),
    'workspace-deletion': noHostPermission(),
    'workspace-queue-input': noHostPermission(),
    'workspace-recovery-decision': noHostPermission(),
    'workspace-review-decision': noHostPermission(),
    'workspace-review-finish': noHostPermission(),
    'workspace-stage-review': noHostPermission(),
    'workspace-takeover': noHostPermission(),
    write: noHostPermission(),
  });

/** Resolves a concrete `ControlWorkerCommand` to its exact exhaustive `CoreWriteMutationKey`. */
export function resolveCoreWriteMutationKey(command: ControlWorkerCommand): CoreWriteMutationKey {
  if (command.operation === 'core-journal') {
    if (command.input.kind === 'host-desired-objects') {
      return `core-journal.host-desired-objects.${command.input.mutation.kind}`;
    }
    if (command.input.kind === '__internal-pump-native-handoff-outbox') {
      return 'core-journal.host-desired-objects.advance-want';
    }
    return `core-journal.${command.input.kind}`;
  }
  if (command.operation === 'nanohost-owner') {
    if (command.mutation.kind === 'runtime-target-close') {
      return 'nanohost-owner.runtime-target.close';
    }
    if (command.mutation.kind === 'runtime-target') {
      return `nanohost-owner.runtime-target.${command.mutation.input.input.kind}`;
    }
    return `nanohost-owner.${command.mutation.kind}`;
  }
  return command.operation;
}

/** Single synchronous entry freeze copying caller input once to a plain frozen envelope (WA1). */
export function freezeEntryInput<Op extends ControlWorkerCommand['operation']>(
  input: CoreWriteEntryInput<Op>
): FrozenEntryEnvelope<Op> {
  const frozen = freezeEntry(input);
  const command = frozen.rawCommand;
  const mutationKey = resolveCoreWriteMutationKey(command);
  const originalKey: CoreWriteOriginalKey = frozen.rawOriginalKey ?? {
    kind: 'receipt',
    scope: frozen.opening.databaseKey,
    key: `${frozen.operation}:${frozen.opening.openingGeneration}`,
  };
  const inputDigest = commandInputHash({
    operation: frozen.operation,
    mutationKey,
    databaseKey: frozen.opening.databaseKey,
    originalKey,
    command,
  });
  return Object.freeze({
    operation: frozen.operation,
    mutationKey,
    opening: frozen.opening,
    command,
    originalKey,
    inputDigest,
    expectedTenure: frozen.rawExpectedTenure ?? null,
    closeIdentity: frozen.rawCloseIdentity ?? null,
    stagePermit: frozen.rawStagePermit ?? null,
    deadline: frozen.rawDeadline ?? deadlineFromTimeoutMs(30_000),
  });
}
