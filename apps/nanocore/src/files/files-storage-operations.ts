import { createHash } from 'node:crypto';
import type { TurnDeliveredFiles } from '@openkit/app-api-schemas';
import { readRetainedV1 } from '@openkit/protocol';
import type {
  StagedWorkspaceReview,
  WorkerOutputManifest,
  WorkspaceApplyPlan,
  WorkspaceApplyResult,
  WorkspaceChangeSet,
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
  WorkspaceQuarantineRecord,
  WorkspaceReconciliationRecord,
  WorkspaceRecoveryDecision,
  WorkspaceSyncReviewItem,
} from '@openkit/protocol/retained';
import {
  EvidenceBundleRecordSchema,
  WorkspaceApplyPlanSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
  WorkspaceRecoveryDecisionSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { decodeTurnRow, type StoredTurnColumns } from '../history/turn-record.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  findPendingPlaceFileDeliveriesInTx,
  type PendingPlaceFileDeliveryReason,
} from '../runtime/execution-turn-storage-ops.js';
import { contentMount } from '../storage/content-body.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  compareWithEarlier,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type SealedStorageOperationBundle,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { recordWorkspaceEvidenceBundle } from './evidence-bundle-records.js';
import { changesByTurn, submittedFilesOfTurn } from './turn-deliveries.js';
import {
  listWorkspaceApplyPlans,
  recordWorkspaceApplyPlanInDb,
} from './workspace-apply-plan-records.js';
import {
  getWorkspaceApplyResult,
  listWorkspaceApplyResults,
  recordWorkspaceApplyResult,
} from './workspace-apply-result-records.js';
import {
  type CollectionChangeSetOrigin,
  createWorkspaceSyncVisibilityFilter,
  isChangeSetSuperseded,
  isCollectionReviewSuperseded,
  listCollectionOriginsByChangeSetIds,
  type ReviewProjectionMeta,
  readCollectionByChangeSetId,
  readReviewProjectionMeta,
  readTurnWorkspaceChangesInDb,
  type StoredTurnWorkspaceChanges,
  stageCapturedCandidateInDb,
} from './workspace-candidate-diff.js';
import {
  type ControlWorkspaceCapture,
  type ControlWorkspaceCaptureResult,
  ControlWorkspaceCaptureResultSchema,
  ControlWorkspaceCaptureSchema,
} from './workspace-capture-codecs.js';
import {
  sameWorkspaceSnapshot,
  WorkspaceCollectionError,
  WorkspaceSnapshotPairSchema,
} from './workspace-collect-wire.js';
import {
  type FilesystemWorkspaceStagingRootRecord,
  getFilesystemWorkspaceStagingRoot,
} from './workspace-filesystem-staging.js';
import {
  listWorkerOutputManifests,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from './workspace-handoff-read.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
  WorkspaceBackendHandoffRefusal,
} from './workspace-materialization-records.js';
import { materialStorageOperations } from './workspace-materials.js';
import { listWorkspaceQuarantineRecords } from './workspace-quarantine-records.js';
import { resolveWorkspaceReconciliationRecord } from './workspace-reconciliation-decision.js';
import { listWorkspaceReconciliationRecords } from './workspace-reconciliation-read.js';
import {
  completeWorkspaceCaptureRecovery,
  recordWorkspaceCaptureRecovery,
} from './workspace-reconciliation-records.js';
import {
  type ControlWorkspaceReviewDecision,
  ControlWorkspaceReviewDecisionSchema,
  type ControlWorkspaceReviewFinish,
  ControlWorkspaceReviewFinishSchema,
  WorkspaceReviewDecisionRefusal,
} from './workspace-review-codecs.js';
import {
  applyWorkspaceReviewDecisionInDb,
  getWorkspaceSyncReview,
  listWorkspaceSyncReviews,
  updateWorkspaceSyncReviewDecision,
} from './workspace-review-records.js';
import {
  acceptWorkspaceBaseline,
  acceptWorkspaceCapture,
  authorizeWorkspaceBaselineInitialization,
  moveAcceptedBase,
  type RawWorkspaceCapture,
  RawWorkspaceCaptureV1Schema,
  readUncollectedRecords,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  recoverWorkspaceSnapshotCursor,
  WorkspaceCollectionIdentitySchema,
} from './workspace-snapshot-chain.js';
import { listWorkspaceChangeSets } from './workspace-sync-records.js';

/** Adapts a confined worker `StorageReadTx` into the minimal synchronous read surface expected by SQL helpers. */
function readTxAsWorkspaceDb(
  workspaceId: string,
  tx: StorageReadTx
): Pick<WorkspaceDb, 'scope' | 'workspaceId' | 'dataRoot' | 'sqlite'> {
  const sqlite = {
    inTransaction: true,
    readonly: true,
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => tx.get(sql, ...params),
        all: (...params: unknown[]) => tx.all(sql, ...params),
        pluck: () => ({
          get: (...params: unknown[]) => {
            const row = tx.get<Record<string, unknown>>(sql, ...params);
            return row ? Object.values(row)[0] : undefined;
          },
          all: (...params: unknown[]) =>
            tx.all<Record<string, unknown>>(sql, ...params).map((row) => Object.values(row)[0]),
        }),
      };
    },
    transaction:
      <T extends (...args: never[]) => unknown>(fn: T) =>
      (...args: Parameters<T>) =>
        fn(...args),
  } as unknown as WorkspaceDb['sqlite'];
  return { scope: 'workspace', workspaceId, dataRoot: '', sqlite };
}

/** Adapts a confined worker `StorageWriteTx` so every SQL statement still runs through `ctx.tx` guards. */
function writeTxAsWorkspaceDb(workspaceId: string, tx: StorageWriteTx): WorkspaceDb {
  const sqlite = {
    inTransaction: true,
    readonly: false,
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => tx.get(sql, ...params),
        all: (...params: unknown[]) => tx.all(sql, ...params),
        run: (...params: unknown[]) => tx.run(sql, ...params),
        pluck: () => ({
          get: (...params: unknown[]) => {
            const row = tx.get<Record<string, unknown>>(sql, ...params);
            return row ? Object.values(row)[0] : undefined;
          },
          all: (...params: unknown[]) =>
            tx.all<Record<string, unknown>>(sql, ...params).map((row) => Object.values(row)[0]),
        }),
      };
    },
    transaction:
      <T extends (...args: never[]) => unknown>(fn: T) =>
      (...args: Parameters<T>) =>
        fn(...args),
  } as unknown as WorkspaceDb['sqlite'];
  return { scope: 'workspace', workspaceId, dataRoot: '', sqlite } as WorkspaceDb;
}

function requireField(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown> | null)?.[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Files',
      check: field,
      stage: 'validate',
    });
  }
  return value;
}

function mapFilesError(error: unknown, stage: string): never {
  if (error instanceof StorageOperationRefusalError) throw error;
  let refusal: ApprovedStorageRefusalCode = 'conflict';
  let check = 'files';
  if (error instanceof StoreRecordNotFoundError) {
    refusal = 'not_found';
    check = 'files-not-found';
  } else if (error instanceof WorkspaceCollectionError) {
    refusal = 'recovery_required';
    check = 'files-collection';
  } else if (error instanceof WorkspaceBackendHandoffRefusal) {
    refusal = 'conflict';
    check = 'files-handoff';
  } else if (error instanceof WorkspaceReviewDecisionRefusal) {
    refusal =
      error.code === 'review_absent' || error.code === 'change_set_absent'
        ? 'not_found'
        : error.code === 'unsupported_retained_format'
          ? 'recovery_required'
          : 'conflict';
    check = 'files-review';
  } else if (error instanceof OperationError) {
    if (error.code === WORKSPACE_ACCESS_DENIED.code) refusal = WORKSPACE_ACCESS_DENIED.code;
    else if (error.code === 'invalid_request') refusal = 'invalid_request';
    else if (error.code === 'source_digest_mismatch') refusal = 'source_digest_mismatch';
    else if (error.code === 'stale') refusal = 'stale';
    else if (error.code === 'not_found') refusal = 'not_found';
    else if (error.code === 'recovery_required') refusal = 'recovery_required';
    else if (error.code === 'idempotency_key_conflict') refusal = 'idempotency_key_conflict';
    else
      refusal =
        error.status === 404 ? 'not_found' : error.status === 400 ? 'invalid_request' : 'conflict';
    check = 'files-operation';
  } else if (error instanceof z.ZodError) {
    refusal = 'invalid_request';
    check = 'files-schema';
  } else {
    throw error;
  }
  throw new StorageOperationRefusalError(
    refusal,
    { owner: 'Files', check, stage },
    { cause: error }
  );
}

const BaselinePublishSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('initialize'), identity: WorkspaceCollectionIdentitySchema }),
  z.strictObject({
    action: z.literal('accept'),
    identity: WorkspaceCollectionIdentitySchema,
    head: WorkspaceSnapshotPairSchema,
    expectedTree: z.string().nullable(),
    acceptedCommit: z.string().nullable(),
  }),
  z.strictObject({
    action: z.literal('recover'),
    identity: WorkspaceCollectionIdentitySchema,
    expectedAcceptedBase: WorkspaceSnapshotPairSchema,
    expectedHead: WorkspaceSnapshotPairSchema,
    cause: z.enum(['snapshot_unavailable', 'accepted_base_unknown']),
  }),
]);

/** Request to initialize, accept, or recover a Worker directory baseline in Workspace storage. */
export type FilesBaselinePublishInput = z.input<typeof BaselinePublishSchema>;

const BackendHandoffInputSchema = z
  .strictObject({
    workspaceId: z.string().min(1),
    inputSnapshots: z.array(WorkspaceInputSnapshotSchema),
    materializationRecords: z.array(WorkspaceMaterializationRecordSchema),
  })
  .refine((input) =>
    [...input.inputSnapshots, ...input.materializationRecords].every(
      (row) => row.workspaceId === input.workspaceId
    )
  );

/** Off-Main decision snapshot for one staged synchronization review. */
export interface FilesSyncReviewDecisionContext {
  readonly review: WorkspaceSyncReviewItem;
  readonly hasConflictingArtifactReview: boolean;
  readonly applyResult: WorkspaceApplyResult | null;
  readonly staging: FilesystemWorkspaceStagingRootRecord | null;
  readonly collection: CollectionChangeSetOrigin | null;
}

export type FilesSyncListQuery =
  | { readonly kind: 'reviews' }
  | { readonly kind: 'attention-reviews' }
  | { readonly kind: 'review'; readonly reviewId: string }
  | { readonly kind: 'review-decision-context'; readonly reviewId: string }
  | { readonly kind: 'turn-changes'; readonly threadId: string; readonly turnId: string }
  | {
      readonly kind: 'turn-deliveries';
      readonly threadId: string;
      readonly turnId: string;
      /** Whether the caller may read Artifacts now. Without it the answer has no submitted files. */
      readonly mayReadArtifacts: boolean;
    }
  | { readonly kind: 'input-snapshots' }
  | { readonly kind: 'materializations' }
  | { readonly kind: 'output-manifests' }
  | { readonly kind: 'change-sets' }
  | { readonly kind: 'staged-reviews' }
  | { readonly kind: 'apply-results' }
  | { readonly kind: 'apply-result'; readonly applyResultId: string }
  | { readonly kind: 'apply-plans' }
  | { readonly kind: 'reconciliations' }
  | { readonly kind: 'quarantines' };

export type FilesCaptureReadQuery =
  | { readonly kind: 'records'; readonly collectionIds: readonly string[] }
  | {
      readonly kind: 'attachment';
      readonly threadId: string;
      readonly turnId: string;
      readonly attemptId: string;
    }
  | {
      readonly kind: 'collection';
      readonly storageRef: string;
      readonly workSlot: string;
      readonly collectionId: string;
    }
  | { readonly kind: 'bundle'; readonly collectionId: string }
  | { readonly kind: 'uncollected-launches' };

/** Files-owned off-Main Sync, Capture, Review, Apply and Reconciliation storage operations. */
export const filesSyncStorageOperations = defineOwnerStorageOperations('Files', {
  applyPlanRecord: {
    kind: 'write',
    op: 'files.apply-plan.record',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceApplyPlanSchema.safeParse(
        (payload as { plan?: unknown } | null)?.plan
      );
      if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'apply-plan',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, plan: parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => WorkspaceApplyPlanSchema.parse(value),
    answer: {
      requested: (_ctx, input: { readonly plan: WorkspaceApplyPlan }) => input.plan.id,
      key: (result: WorkspaceApplyPlan) => result.id,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: { readonly workspaceId: string; readonly plan: WorkspaceApplyPlan }) => {
      try {
        return recordWorkspaceApplyPlanInDb(
          writeTxAsWorkspaceDb(input.workspaceId, ctx.tx),
          input.plan
        );
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  backendHandoffRecord: {
    kind: 'write',
    op: 'files.backend-handoff.record',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = BackendHandoffInputSchema.safeParse({
        workspaceId,
        inputSnapshots: (payload as { inputSnapshots?: unknown } | null)?.inputSnapshots,
        materializationRecords: (payload as { materializationRecords?: unknown } | null)
          ?.materializationRecords,
      });
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'backend-handoff',
          stage: 'validate',
        });
      }
      return {
        workspaceId,
        caller,
        inputSnapshots: parsed.data.inputSnapshots,
        materializationRecords: parsed.data.materializationRecords,
      };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as {
        readonly inputSnapshots: WorkspaceInputSnapshot[];
        readonly materializationRecords: WorkspaceMaterializationRecord[];
      },
    answer: {
      requested: (
        _ctx,
        input: {
          readonly workspaceId: string;
          readonly inputSnapshots: readonly WorkspaceInputSnapshot[];
          readonly materializationRecords: readonly WorkspaceMaterializationRecord[];
        }
      ) =>
        input.inputSnapshots.length > 0 || input.materializationRecords.length > 0
          ? input.workspaceId
          : null,
      key: (result: {
        readonly inputSnapshots: WorkspaceInputSnapshot[];
        readonly materializationRecords: WorkspaceMaterializationRecord[];
      }) => {
        const workspaceIds = [
          ...result.inputSnapshots.map((snapshot) => snapshot.workspaceId),
          ...result.materializationRecords.map((record) => record.workspaceId),
        ];
        if (workspaceIds.length === 0) return null;
        return workspaceIds.every((id) => id === workspaceIds[0]) ? workspaceIds[0]! : 'mismatch';
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly inputSnapshots: readonly WorkspaceInputSnapshot[];
        readonly materializationRecords: readonly WorkspaceMaterializationRecord[];
      }
    ) => {
      try {
        return {
          inputSnapshots: input.inputSnapshots.map((snapshot) =>
            recordWorkspaceInputSnapshot(ctx.tx, snapshot)
          ),
          materializationRecords: input.materializationRecords.map((record) =>
            recordWorkspaceMaterializationRecord(ctx.tx, record)
          ),
        };
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  baselinePublish: {
    kind: 'write',
    op: 'files.baseline.publish',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = BaselinePublishSchema.safeParse(
        (payload as { baseline?: unknown } | null)?.baseline
      );
      if (!parsed.success || parsed.data.identity.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'baseline',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, baseline: parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly ok: true; readonly moved?: boolean | undefined },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly baseline: FilesBaselinePublishInput }
    ) => {
      try {
        if (input.baseline.action === 'initialize') {
          authorizeWorkspaceBaselineInitialization(ctx.tx, input.baseline.identity);
        } else if (input.baseline.action === 'recover') {
          const moved = recoverWorkspaceSnapshotCursor(
            ctx.tx,
            input.baseline.identity,
            {
              acceptedBase: input.baseline.expectedAcceptedBase,
              head: input.baseline.expectedHead,
            },
            input.baseline.cause
          );
          return { ok: true as const, moved };
        } else {
          acceptWorkspaceBaseline(
            ctx.tx,
            input.baseline.identity,
            input.baseline.head,
            input.baseline.expectedTree,
            input.baseline.acceptedCommit
          );
        }
        return { ok: true as const };
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  capturePublish: {
    kind: 'write',
    op: 'files.capture.publish',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const raw = payload as {
        readonly capture?: unknown;
        readonly candidateBytes?: Uint8Array | null;
      };
      const parsed = ControlWorkspaceCaptureSchema.safeParse(raw.capture);
      if (!parsed.success || parsed.data.identity.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'capture',
          stage: 'validate',
        });
      }
      const candidateBytes: Uint8Array | null =
        raw.candidateBytes instanceof Uint8Array ? raw.candidateBytes : null;
      return { workspaceId, caller, capture: parsed.data, candidateBytes };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => ControlWorkspaceCaptureResultSchema.parse(value),
    answer: {
      requested: (_ctx, input: { readonly workspaceId: string }) => input.workspaceId,
      key: (result: ControlWorkspaceCaptureResult) =>
        result.kind === 'receipt' ? result.receipt.identity.workspaceId : result.record.workspaceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly capture: ControlWorkspaceCapture;
        readonly candidateBytes: Uint8Array | null;
      }
    ): ControlWorkspaceCaptureResult => {
      try {
        const db = writeTxAsWorkspaceDb(input.workspaceId, ctx.tx);
        const { capture, candidateBytes } = input;
        const candidateBuffer =
          candidateBytes === null
            ? null
            : Buffer.isBuffer(candidateBytes)
              ? candidateBytes
              : Buffer.from(candidateBytes);
        const source: RawWorkspaceCapture | null =
          'source' in capture && capture.source !== null && candidateBuffer !== null
            ? {
                ...RawWorkspaceCaptureV1Schema.parse(capture.source),
                candidate: candidateBuffer,
              }
            : null;
        if ('source' in capture && (capture.source !== null) !== (source !== null)) {
          throw new OperationError(
            'recovery_required',
            'Workspace capture source bytes are unavailable.',
            409
          );
        }
        const recordEvidence = (bundle: Parameters<typeof recordWorkspaceEvidenceBundle>[1]) => {
          recordWorkspaceEvidenceBundle(db, bundle);
        };
        if (capture.action === 'claim') {
          const record = recordWorkspaceCaptureRecovery(
            ctx.tx,
            input.workspaceId,
            capture.anchor,
            capture.identity,
            null,
            capture.successorAttemptId,
            recordEvidence
          );
          return ControlWorkspaceCaptureResultSchema.parse({ kind: 'recovery', record });
        }
        if (capture.action === 'recover') {
          const record = recordWorkspaceCaptureRecovery(
            ctx.tx,
            input.workspaceId,
            capture.anchor,
            capture.identity,
            source,
            undefined,
            recordEvidence
          );
          return ControlWorkspaceCaptureResultSchema.parse({ kind: 'recovery', record });
        }
        if (capture.action === 'complete') {
          const record = completeWorkspaceCaptureRecovery(
            ctx.tx,
            input.workspaceId,
            capture.anchor,
            capture.identity,
            source,
            recordEvidence
          );
          return ControlWorkspaceCaptureResultSchema.parse({ kind: 'recovery', record });
        }
        const outcome = acceptWorkspaceCapture(
          ctx.tx,
          capture.identity,
          capture.result,
          candidateBuffer
        );
        stageCapturedCandidateInDb(db, ctx.tx, outcome);
        if (capture.idleAnchor) {
          completeWorkspaceCaptureRecovery(
            ctx.tx,
            input.workspaceId,
            capture.idleAnchor,
            capture.identity,
            source,
            recordEvidence
          );
        }
        return ControlWorkspaceCaptureResultSchema.parse({
          kind: 'receipt',
          receipt: {
            identity: outcome.identity,
            result: outcome.result,
            candidate: outcome.candidate
              ? {
                  byteLength: outcome.candidate.length,
                  sha256: `sha256:${createHash('sha256').update(outcome.candidate).digest('hex')}`,
                }
              : null,
            isLink: outcome.isLink,
            credentialCheck: outcome.credentialCheck,
          },
        });
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  reviewDecide: {
    kind: 'write',
    op: 'files.review.decide',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ControlWorkspaceReviewDecisionSchema.safeParse(
        (payload as { decision?: unknown } | null)?.decision
      );
      if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'review-decision',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, decision: parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly caller: StorageCaller;
        readonly decision: ControlWorkspaceReviewDecision;
      }
    ) => {
      if (
        input.caller.kind === 'user' &&
        input.decision.actor?.kind === 'user' &&
        input.decision.actor.id !== input.caller.userId
      ) {
        return { allowed: false, code: WORKSPACE_ACCESS_DENIED.code } as const;
      }
      return authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
    },
    validateOutput: (value: unknown) => value as WorkspaceSyncReviewItem,
    answer: {
      requested: (_ctx, input: { readonly decision: ControlWorkspaceReviewDecision }) =>
        input.decision.reviewId,
      key: (result: WorkspaceSyncReviewItem) => result.review.id,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly caller: StorageCaller;
        readonly decision: ControlWorkspaceReviewDecision;
      }
    ) => {
      try {
        const db = writeTxAsWorkspaceDb(input.workspaceId, ctx.tx);
        const existing = getWorkspaceSyncReview(db, input.workspaceId, input.decision.reviewId);
        if (
          existing &&
          !createWorkspaceSyncVisibilityFilter(
            ctx.tx,
            input.workspaceId,
            input.caller
          ).canReadReview(existing.review.id, existing.changeSet.id, existing.artifactId)
        ) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'review-visibility',
            stage: 'execute',
          });
        }
        if (
          existing &&
          existing.review.status === 'pending' &&
          isChangeSetSuperseded(ctx.tx, input.workspaceId, existing.changeSet.id)
        ) {
          throw new StorageOperationRefusalError('review_superseded', {
            owner: 'Files',
            check: 'review-superseded',
            stage: 'execute',
          });
        }
        return applyWorkspaceReviewDecisionInDb(db, input.decision);
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  reviewFinish: {
    kind: 'write',
    op: 'files.review.finish',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: true,
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ControlWorkspaceReviewFinishSchema.safeParse(
        (payload as { finish?: unknown } | null)?.finish
      );
      if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'review-finish',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, finish: parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly caller: StorageCaller;
        readonly finish: ControlWorkspaceReviewFinish;
      }
    ) => {
      if (
        input.caller.kind === 'user' &&
        input.finish.actor?.kind === 'user' &&
        input.finish.actor.id !== input.caller.userId
      ) {
        return { allowed: false, code: WORKSPACE_ACCESS_DENIED.code } as const;
      }
      return authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
    },
    validateOutput: (value: unknown) =>
      value as
        | {
            readonly outcome: 'applied';
            readonly review: StagedWorkspaceReview;
            readonly workspaceApplyResult: WorkspaceApplyResult;
          }
        | {
            readonly outcome: 'refused';
            readonly reviewId: string;
            readonly code:
              | 'review_superseded'
              | 'slot_collection_active'
              | 'base_changed'
              | 'recovery_required';
            readonly blockingTurnId: string | null;
            readonly reason?: PendingPlaceFileDeliveryReason | 'unreadable' | null;
            readonly detail?: string | null;
          },
    answer: {
      requested: (_ctx, input: { readonly finish: ControlWorkspaceReviewFinish }) =>
        input.finish.reviewId,
      key: (
        result:
          | { readonly outcome: 'applied'; readonly review: StagedWorkspaceReview }
          | { readonly outcome: 'refused'; readonly reviewId: string }
      ) => (result.outcome === 'applied' ? result.review.id : result.reviewId),
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly caller: StorageCaller;
        readonly finish: ControlWorkspaceReviewFinish;
      }
    ) => {
      try {
        const db = writeTxAsWorkspaceDb(input.workspaceId, ctx.tx);
        const existing = getWorkspaceSyncReview(db, input.workspaceId, input.finish.reviewId);
        const visibility = createWorkspaceSyncVisibilityFilter(
          ctx.tx,
          input.workspaceId,
          input.caller
        );
        if (
          existing &&
          !visibility.canReadReview(existing.review.id, existing.changeSet.id, existing.artifactId)
        ) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'review-visibility',
            stage: 'execute',
          });
        }
        if (input.finish.advanceCursor) {
          const { storageRef, workSlot, expectedAcceptedBase, nextAcceptedBase } =
            input.finish.advanceCursor;
          const cursor = readWorkspaceSnapshotCursor(ctx.tx, {
            workspaceId: input.workspaceId,
            storageRef,
            workSlot,
          });
          if (!cursor || !sameWorkspaceSnapshot(cursor.acceptedBase, expectedAcceptedBase)) {
            return {
              outcome: 'refused' as const,
              reviewId: input.finish.reviewId,
              code: 'base_changed' as const,
              blockingTurnId: null,
            };
          }
          const origin = existing
            ? readCollectionByChangeSetId(ctx.tx, input.workspaceId, existing.changeSet.id)
            : null;
          if (
            !origin ||
            !sameWorkspaceSnapshot(cursor.head, nextAcceptedBase) ||
            (existing?.review.status === 'pending' &&
              isCollectionReviewSuperseded(ctx.tx, input.workspaceId, origin))
          ) {
            return {
              outcome: 'refused' as const,
              reviewId: input.finish.reviewId,
              code: 'review_superseded' as const,
              blockingTurnId: null,
            };
          }
          const pending = findPendingPlaceFileDeliveriesInTx(ctx.tx, ctx.coreTx, ctx.nanohostTx, {
            workspaceId: input.workspaceId,
            storageRef,
            workSlot,
          });
          if (pending.status === 'unreadable') {
            return {
              outcome: 'refused' as const,
              reviewId: input.finish.reviewId,
              code: 'recovery_required' as const,
              blockingTurnId: null,
              reason: 'unreadable' as const,
              detail: pending.detail,
            };
          }
          if (pending.status === 'waiting') {
            const visibleBlockingTurnId = visibility.canReadThread(pending.blocker.threadId)
              ? pending.blocker.turnId
              : null;
            return {
              outcome: 'refused' as const,
              reviewId: input.finish.reviewId,
              code: 'slot_collection_active' as const,
              blockingTurnId: visibleBlockingTurnId,
              reason: pending.blocker.reason,
            };
          }
          moveAcceptedBase(
            ctx.tx,
            { workspaceId: input.workspaceId, storageRef, workSlot },
            nextAcceptedBase
          );
        }
        const workspaceApplyResult = recordWorkspaceApplyResult(db, {
          ...(input.finish.actor ? { actor: input.finish.actor } : {}),
          ...(input.finish.authentication ? { authentication: input.finish.authentication } : {}),
          requestId: input.finish.requestId,
          result: input.finish.result,
        });
        const updatedReview = updateWorkspaceSyncReviewDecision(db, {
          workspaceId: input.finish.workspaceId,
          reviewId: input.finish.reviewId,
          status: 'accepted',
          requestId: input.finish.requestId,
          updatedAt: input.finish.updatedAt,
          ...(input.finish.actor ? { actor: input.finish.actor } : {}),
          ...(input.finish.authentication ? { authentication: input.finish.authentication } : {}),
        });
        return {
          outcome: 'applied' as const,
          review: updatedReview.review,
          workspaceApplyResult,
        };
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  recoveryDecide: {
    kind: 'write',
    op: 'files.recovery.decide',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const reconciliationRecordId = requireField(payload, 'reconciliationRecordId');
      const requestId = requireField(payload, 'requestId');
      const decidedAt = requireField(payload, 'decidedAt');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const decision = WorkspaceRecoveryDecisionSchema.safeParse(
        (payload as { decision?: unknown } | null)?.decision
      );
      if (!decision.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'recovery-decision',
          stage: 'validate',
        });
      }
      return {
        workspaceId,
        reconciliationRecordId,
        requestId,
        decidedAt,
        decision: decision.data,
        caller,
      };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceReconciliationRecord,
    answer: {
      requested: (_ctx, input: { readonly reconciliationRecordId: string }) =>
        input.reconciliationRecordId,
      key: (result: WorkspaceReconciliationRecord) => result.id,
      project: (
        tx,
        input: { readonly workspaceId: string; readonly caller: StorageCaller },
        { receipt }
      ) => {
        const storedReceipt = receipt as StoredIdempotencyReceipt;
        const record = listWorkspaceReconciliationRecords(tx, input.workspaceId).find(
          (candidate) => candidate.id === storedReceipt.responseId
        );
        if (
          !record ||
          !createWorkspaceSyncVisibilityFilter(
            tx,
            input.workspaceId,
            input.caller
          ).canReadReconciliation(record)
        ) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'recovery-replay',
            stage: 'replay',
          });
        }
        return record;
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace_sync.recovery.decide',
      keyFromInput: (input: {
        readonly workspaceId: string;
        readonly reconciliationRecordId: string;
        readonly requestId: string;
        readonly decision: WorkspaceRecoveryDecision;
      }) => ({
        requestId: `workspace_sync.recovery.decide:${input.requestId}`,
        scope: {
          workspaceId: input.workspaceId,
          reconciliationRecordId: input.reconciliationRecordId,
        },
        semanticInput: { decision: input.decision },
        responseKind: 'workspace_sync_review',
        responseId: input.reconciliationRecordId,
      }),
      authorizeReplay: (
        ctx,
        input: { readonly workspaceId: string; readonly caller: StorageCaller }
      ) => authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: {
          readonly workspaceId: string;
          readonly reconciliationRecordId: string;
          readonly requestId: string;
          readonly decision: WorkspaceRecoveryDecision;
        },
        expired: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const audit = tx.get<{ readonly summary: string }>(
          `SELECT summary
           FROM audit_events
           WHERE workspace_id = ?
             AND action = 'workspace_sync.recovery.decide'
             AND request_id = ?
             AND resource = ?
           ORDER BY created_at ASC, audit_event_id ASC
           LIMIT 1`,
          input.workspaceId,
          input.requestId,
          input.reconciliationRecordId
        );
        if (audit) {
          let recorded: unknown;
          try {
            recorded = JSON.parse(audit.summary);
          } catch {
            return 'unknown';
          }
          if (
            !recorded ||
            typeof recorded !== 'object' ||
            typeof (recorded as { decision?: unknown }).decision !== 'string'
          ) {
            return 'unknown';
          }
          return compareWithEarlier(
            input.reconciliationRecordId,
            { decision: (recorded as { decision: string }).decision },
            { decision: input.decision }
          );
        }
        return expired ? 'unknown' : 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly reconciliationRecordId: string;
        readonly requestId: string;
        readonly decision: WorkspaceRecoveryDecision;
        readonly decidedAt: string;
        readonly caller: StorageCaller;
      }
    ): void => {
      try {
        const record = listWorkspaceReconciliationRecords(ctx.tx, input.workspaceId).find(
          (candidate) => candidate.id === input.reconciliationRecordId
        );
        if (
          !record ||
          !createWorkspaceSyncVisibilityFilter(
            ctx.tx,
            input.workspaceId,
            input.caller
          ).canReadReconciliation(record)
        ) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'recovery-visibility',
            stage: 'execute',
          });
        }
        resolveWorkspaceReconciliationRecord({
          tx: ctx.tx,
          workspaceId: input.workspaceId,
          reconciliationRecordId: input.reconciliationRecordId,
          decision: input.decision,
          decidedAt: input.decidedAt,
          workerOutputManifests: listWorkerOutputManifests(ctx.tx, input.workspaceId),
        });
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            actor:
              input.caller.kind === 'user'
                ? { kind: 'user', id: input.caller.userId }
                : { kind: 'system', id: 'nanocore-files', responsibleUserId: null },
            category: 'command',
            action: 'workspace_sync.recovery.decide',
            resource: input.reconciliationRecordId,
            outcome: 'succeeded',
            summary: JSON.stringify({ decision: input.decision }),
            now: new Date(ctx.now),
          })
        );
      } catch (error: unknown) {
        mapFilesError(error, 'execute');
      }
    },
  },
  syncList: {
    kind: 'read',
    op: 'files.sync.list',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: 'optional',
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const query = (payload as { query?: unknown } | null)?.query as FilesSyncListQuery;
      if (!query || typeof query !== 'object' || typeof query.kind !== 'string') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'sync-query',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, query };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly caller: StorageCaller;
        readonly query: FilesSyncListQuery;
      }
    ):
      | (WorkspaceSyncReviewItem & Partial<ReviewProjectionMeta>)[]
      | {
          readonly reviews: readonly WorkspaceSyncReviewItem[];
          readonly conflictingArtifactIds: readonly string[];
          readonly originByChangeSetId: Record<
            string,
            { readonly threadId: string; readonly turnId: string }
          >;
        }
      | (WorkspaceSyncReviewItem & Partial<ReviewProjectionMeta>)
      | FilesSyncReviewDecisionContext
      | StoredTurnWorkspaceChanges
      | TurnDeliveredFiles
      | WorkspaceInputSnapshot[]
      | WorkspaceMaterializationRecord[]
      | WorkerOutputManifest[]
      | WorkspaceChangeSet[]
      | StagedWorkspaceReview[]
      | WorkspaceApplyResult[]
      | WorkspaceApplyResult
      | WorkspaceApplyPlan[]
      | WorkspaceReconciliationRecord[]
      | WorkspaceQuarantineRecord[]
      | null => {
      try {
        const db = readTxAsWorkspaceDb(input.workspaceId, ctx.tx) as WorkspaceDb;
        const visibility = createWorkspaceSyncVisibilityFilter(
          ctx.tx,
          input.workspaceId,
          input.caller
        );
        switch (input.query.kind) {
          case 'reviews':
            return listWorkspaceSyncReviews(db, input.workspaceId).filter((item) =>
              visibility.canReadReview(item.review.id, item.changeSet.id, item.artifactId)
            );
          case 'attention-reviews': {
            const reviews = listWorkspaceSyncReviews(db, input.workspaceId).filter(
              (item) =>
                visibility.canReadReview(item.review.id, item.changeSet.id, item.artifactId) &&
                !(
                  item.review.status === 'pending' &&
                  isChangeSetSuperseded(ctx.tx, input.workspaceId, item.changeSet.id)
                )
            );
            const conflictingArtifactIds = ctx.tx
              .all<{ readonly artifact_id: string }>(
                'SELECT DISTINCT artifact_id FROM artifact_reviews WHERE workspace_id = ?',
                input.workspaceId
              )
              .map((row) => row.artifact_id);
            const allOrigins = listCollectionOriginsByChangeSetIds(ctx.tx, input.workspaceId);
            const originByChangeSetId: Record<
              string,
              { readonly threadId: string; readonly turnId: string }
            > = {};
            for (const item of reviews) {
              const origin = allOrigins[item.changeSet.id];
              if (origin) originByChangeSetId[item.changeSet.id] = origin;
            }
            return { reviews, conflictingArtifactIds, originByChangeSetId };
          }
          case 'review': {
            const item = getWorkspaceSyncReview(db, input.workspaceId, input.query.reviewId);
            if (
              !item ||
              !visibility.canReadReview(item.review.id, item.changeSet.id, item.artifactId)
            ) {
              return null;
            }
            return {
              ...item,
              ...readReviewProjectionMeta(
                ctx.tx,
                input.workspaceId,
                item.changeSet.id,
                item.review.status,
                visibility.canReadThread
              ),
            };
          }
          case 'review-decision-context': {
            const review = getWorkspaceSyncReview(db, input.workspaceId, input.query.reviewId);
            if (
              !review ||
              !visibility.canReadReview(review.review.id, review.changeSet.id, review.artifactId)
            ) {
              return null;
            }
            const conflictRow = ctx.tx.get<{ readonly ok: number }>(
              'SELECT 1 AS ok FROM artifact_reviews WHERE workspace_id = ? AND artifact_id = ? LIMIT 1',
              input.workspaceId,
              review.artifactId
            );
            return {
              review,
              hasConflictingArtifactReview: conflictRow !== undefined,
              applyResult: getWorkspaceApplyResult(
                db,
                input.workspaceId,
                `war_${input.query.reviewId}`
              ),
              staging: getFilesystemWorkspaceStagingRoot(
                db,
                input.workspaceId,
                input.query.reviewId
              ),
              collection: readCollectionByChangeSetId(
                ctx.tx,
                input.workspaceId,
                review.changeSet.id
              ),
            };
          }
          case 'turn-changes':
          case 'turn-deliveries': {
            if (!visibility.canReadThread(input.query.threadId)) {
              throw new StorageOperationRefusalError('not_found', {
                owner: 'Files',
                check: 'turn-changes-visibility',
                stage: 'read',
              });
            }
            const changes = readTurnWorkspaceChangesInDb(
              db,
              ctx.tx,
              input.workspaceId,
              input.query.threadId,
              input.query.turnId,
              visibility.canReadThread,
              {
                coreTx: ctx.coreTx,
                nanohostTx: ctx.nanohostTx,
                nanohostUnavailable: ctx.nanohostUnavailable,
              }
            );
            if (input.query.kind === 'turn-changes') return changes;
            const { threadId, turnId, mayReadArtifacts } = input.query;
            const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
            const contentRoot = ctx.dataRoot ? contentMount(ctx.dataRoot, owner).root : null;
            return {
              ...(mayReadArtifacts
                ? {
                    submitted: submittedFilesOfTurn(
                      { tx: ctx.tx, owner, contentRoot },
                      threadId,
                      turnId
                    ),
                  }
                : {}),
              changedByTurn: changesByTurn(changes),
            };
          }
          case 'input-snapshots':
            return listWorkspaceInputSnapshots(ctx.tx, input.workspaceId).filter((snapshot) =>
              visibility.canReadInputSnapshot(snapshot.id)
            );
          case 'materializations':
            return listWorkspaceMaterializationRecords(ctx.tx, input.workspaceId).filter((record) =>
              visibility.canReadMaterialization(record.id, record.readinessEvidence)
            );
          case 'output-manifests':
            return listWorkerOutputManifests(ctx.tx, input.workspaceId).filter((manifest) =>
              visibility.canReadOutputManifest(manifest)
            );
          case 'change-sets':
            return listWorkspaceChangeSets(ctx.tx, input.workspaceId).filter((changeSet) =>
              visibility.canReadChangeSet(
                changeSet.id,
                changeSet.artifactIds,
                changeSet.evidenceRefs
              )
            );
          case 'staged-reviews':
            return listWorkspaceSyncReviews(db, input.workspaceId)
              .filter((item) =>
                visibility.canReadReview(item.review.id, item.changeSet.id, item.artifactId)
              )
              .map((item) => item.review);
          case 'apply-results':
            return listWorkspaceApplyResults(db, input.workspaceId).filter((result) =>
              visibility.canReadReview(result.reviewId, result.changeSetId)
            );
          case 'apply-result': {
            const result = getWorkspaceApplyResult(
              db,
              input.workspaceId,
              input.query.applyResultId
            );
            if (!result || !visibility.canReadReview(result.reviewId, result.changeSetId)) {
              return null;
            }
            return result;
          }
          case 'apply-plans':
            return listWorkspaceApplyPlans(db, input.workspaceId).filter((plan) =>
              visibility.canReadReview(plan.reviewId, plan.changeSetId)
            );
          case 'reconciliations':
            return listWorkspaceReconciliationRecords(ctx.tx, input.workspaceId).filter((record) =>
              visibility.canReadReconciliation(record)
            );
          case 'quarantines':
            return listWorkspaceQuarantineRecords(ctx.tx, input.workspaceId).filter((record) =>
              visibility.canReadQuarantine(record)
            );
        }
      } catch (error: unknown) {
        return mapFilesError(error, 'read');
      }
    },
  },
  captureRead: {
    kind: 'read',
    op: 'files.capture.read',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const query = (payload as { query?: unknown } | null)?.query as FilesCaptureReadQuery;
      if (!query || typeof query !== 'object' || typeof query.kind !== 'string') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'capture-query',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, query };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value,
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly query: FilesCaptureReadQuery }
    ) => {
      try {
        switch (input.query.kind) {
          case 'records': {
            const ids = new Set(input.query.collectionIds.map((id) => `wrr_capture_${id}`));
            const records = listWorkspaceReconciliationRecords(ctx.tx, input.workspaceId).filter(
              (row) => ids.has(row.id)
            );
            return { records };
          }
          case 'attachment': {
            const query = input.query;
            const stored = ctx.tx.get<StoredTurnColumns>(
              `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
               FROM control_turns WHERE id = ?`,
              query.turnId
            );
            const turnRow = stored
              ? decodeTurnRow({ kind: 'workspace', workspaceId: input.workspaceId }, stored)
              : null;
            if (!turnRow || turnRow.turn.threadId !== query.threadId) {
              throw new OperationError(
                'recovery_required',
                'Original Turn for Workspace capture attachment is missing.',
                409
              );
            }
            const turnRecord = turnRow.record;
            const commits = ctx.tx.all<{ readonly intent_json: string }>(
              `SELECT intent_json FROM lifecycle_original_commits
               WHERE object_type = 'Turn' AND edge_id = 'T1' AND subject_id = ?`,
              query.turnId
            );
            const matched = commits
              .map((row) => JSON.parse(row.intent_json) as Record<string, unknown>)
              .find((fact) => {
                const admission = fact.sandboxAdmission as Record<string, unknown> | undefined;
                return (
                  admission?.attemptId === query.attemptId &&
                  fact.threadId === query.threadId &&
                  fact.turnId === query.turnId
                );
              });
            if (!matched) {
              throw new OperationError(
                'recovery_required',
                'Original Turn admission for Workspace capture attachment is unavailable.',
                409
              );
            }
            const launch = matched.launch as {
              readonly launchId: string;
              readonly packageSnapshotId: string;
              readonly retainedStorage?: {
                readonly storageRef: string;
                readonly workSlotRef: string;
                readonly attachmentGeneration: number;
              };
            };
            return {
              threadId: query.threadId,
              launchId: launch.launchId,
              packageSnapshotId: launch.packageSnapshotId,
              agentId: typeof turnRecord.agentId === 'string' ? turnRecord.agentId : null,
              retainedStorage: launch.retainedStorage ?? null,
            };
          }
          case 'collection': {
            const row = ctx.tx.get<{
              readonly schemaVersion: unknown;
              readonly identity: string;
            }>(
              `SELECT schema_version AS schemaVersion, identity_json AS identity
               FROM workspace_snapshot_collections
               WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?`,
              input.workspaceId,
              input.query.storageRef,
              input.query.workSlot,
              input.query.collectionId
            );
            if (!row) return null;
            const identity = readRetainedV1(row, () =>
              WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity))
            );
            const receipt = readWorkspaceCollection(ctx.tx, identity);
            if (!receipt) return null;
            return {
              identity: receipt.identity,
              result: receipt.result,
              hasCandidate: receipt.candidate !== null,
            };
          }
          case 'bundle': {
            const row = ctx.tx.get<{
              readonly schema_version: number;
              readonly payload_json: string;
            }>(
              `SELECT schema_version, payload_json FROM evidence_bundles
               WHERE workspace_id = ? AND bundle_id = ?`,
              input.workspaceId,
              `evb_capture_${input.query.collectionId}`
            );
            if (!row) return null;
            return readRetainedV1({ schemaVersion: row.schema_version }, () =>
              EvidenceBundleRecordSchema.parse(JSON.parse(row.payload_json))
            );
          }
          case 'uncollected-launches': {
            const places = ctx.tx.all<{
              readonly storage_ref: string;
              readonly work_slot: string;
            }>(
              `SELECT DISTINCT storage_ref, work_slot FROM workspace_snapshot_collections
               WHERE workspace_id = ?`,
              input.workspaceId
            );
            const launchIds = new Set<string>();
            for (const place of places) {
              const { uncollected } = readUncollectedRecords(ctx.tx, {
                workspaceId: input.workspaceId,
                storageRef: place.storage_ref,
                workSlot: place.work_slot,
              });
              for (const worker of uncollected) launchIds.add(worker.launchId);
            }
            return { launchIds: [...launchIds] };
          }
        }
      } catch (error: unknown) {
        return mapFilesError(error, 'read');
      }
    },
  },
});

/** Storage operation bundles that Files registers in the storage worker. */
export const filesStorageBundles: readonly SealedStorageOperationBundle[] = [
  materialStorageOperations,
  filesSyncStorageOperations,
];
