import { createHash } from 'node:crypto';
import { ActorRefSchema, type Item, readRetainedV1 } from '@openkit/protocol';
import type {
  BackendWorkspaceHandle,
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
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { HistoryWriter } from '../runtime/history-events.js';
import { readThreadRow } from '../runtime/history-records.js';
import { createTurn, endTurn } from '../runtime/history-turns.js';
import {
  WorkspaceCollectionError,
  WorkspaceSnapshotPairSchema,
} from '../runtime/workspace-collect-wire.js';
import {
  type FilesystemWorkspaceStagingRootRecord,
  getFilesystemWorkspaceStagingRoot,
} from '../runtime/workspace-filesystem-staging.js';
import { listWorkspaceQuarantineRecords } from '../runtime/workspace-quarantine-records.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  acceptWorkspaceBaseline,
  acceptWorkspaceCapture,
  authorizeWorkspaceBaselineInitialization,
  type RawWorkspaceCapture,
  RawWorkspaceCaptureV1Schema,
  readWorkspaceCollection,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';
import { listWorkspaceChangeSets } from '../runtime/workspace-sync-records.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  defineOwnerStorageOperations,
  type SealedStorageOperationBundle,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import type { WorkspaceDb } from '../storage/db.js';
import { recordWorkspaceEvidenceBundle } from '../storage/evidence-bundle-records.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  listWorkspaceApplyPlans,
  recordWorkspaceApplyPlanInDb,
} from '../storage/workspace-apply-plan-records.js';
import {
  getWorkspaceApplyResult,
  listWorkspaceApplyResults,
  recordWorkspaceApplyResult,
} from '../storage/workspace-apply-result-records.js';
import {
  type ControlWorkspaceCapture,
  type ControlWorkspaceCaptureResult,
  ControlWorkspaceCaptureResultSchema,
  ControlWorkspaceCaptureSchema,
} from '../storage/workspace-capture-codecs.js';
import {
  listBackendWorkspaceHandles,
  listWorkerOutputManifests,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from '../storage/workspace-handoff-read.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
  WorkspaceBackendHandoffRefusal,
} from '../storage/workspace-materialization-records.js';
import { resolveWorkspaceReconciliationRecord } from '../storage/workspace-reconciliation-decision.js';
import {
  completeWorkspaceCaptureRecovery,
  recordWorkspaceCaptureRecovery,
} from '../storage/workspace-reconciliation-records.js';
import {
  type ControlWorkspaceReviewDecision,
  ControlWorkspaceReviewDecisionSchema,
  type ControlWorkspaceReviewFinish,
  ControlWorkspaceReviewFinishSchema,
  WorkspaceReviewDecisionRefusal,
} from '../storage/workspace-review-codecs.js';
import {
  applyWorkspaceReviewDecisionInDb,
  getWorkspaceSyncReview,
  listWorkspaceSyncReviews,
  updateWorkspaceSyncReviewDecision,
} from '../storage/workspace-review-records.js';
import {
  type ControlWorkspaceStageReview,
  ControlWorkspaceStageReviewSchema,
} from '../storage/workspace-stage-review-codecs.js';
import { applyWorkspaceStageReviewInDb } from '../storage/workspace-stage-review-native.js';
import { materialStorageOperations } from '../workspace-materials.js';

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
]);

export type FilesBaselinePublishInput = z.infer<typeof BaselinePublishSchema>;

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
}

export type FilesSyncListQuery =
  | { readonly kind: 'reviews' }
  | { readonly kind: 'review'; readonly reviewId: string }
  | { readonly kind: 'review-decision-context'; readonly reviewId: string }
  | { readonly kind: 'input-snapshots' }
  | { readonly kind: 'materializations' }
  | { readonly kind: 'backend-handles' }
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
  | { readonly kind: 'bundle'; readonly collectionId: string };

const ArtifactImportPayloadSchema = z.strictObject({
  workspaceId: z.string().min(1),
  actorId: z.string().min(1),
  requestId: z.string().min(1),
  artifactId: z.string().min(1),
  title: z.string().min(1),
  mediaType: z.string().min(1),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  byteLength: z.number().int().nonnegative(),
  commandKey: z.string().min(1),
  inputHash: z.string().regex(/^(sha256:)?[a-f0-9]{64}$/),
});

const ArtifactVersionCommitPayloadSchema = z.strictObject({
  workspaceId: z.string().min(1),
  actorId: z.string().min(1),
  actor: ActorRefSchema,
  requestId: z.string().min(1),
  command: z.enum(['artifact.version-commit', 'artifact.version-file-commit']),
  artifactId: z.string().min(1),
  expectedArtifactVersion: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string().nullable(),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  contentRoot: z.string().min(1),
  commandKey: z.string().min(1),
  inputHash: z.string().regex(/^(sha256:)?[a-f0-9]{64}$/),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  referenceId: z.string().min(1),
});

/** Files-owned off-Main Sync, Capture, Review, Apply, Reconciliation, and Artifact storage operations. */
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
        const db = writeTxAsWorkspaceDb(input.workspaceId, ctx.tx);
        return {
          inputSnapshots: input.inputSnapshots.map((snapshot) =>
            recordWorkspaceInputSnapshot(ctx.tx, snapshot)
          ),
          materializationRecords: input.materializationRecords.map((record) =>
            recordWorkspaceMaterializationRecord(ctx.tx, record, {
              recordEvidence: (bundle) => recordWorkspaceEvidenceBundle(db, bundle),
            })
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
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly baseline: FilesBaselinePublishInput }
    ) => {
      try {
        if (input.baseline.action === 'initialize') {
          authorizeWorkspaceBaselineInitialization(ctx.tx, input.baseline.identity);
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
  stageReviewPublish: {
    kind: 'write',
    op: 'files.stage-review.publish',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ControlWorkspaceStageReviewSchema.safeParse(
        (payload as { stageReview?: unknown } | null)?.stageReview
      );
      if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'stage-review',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, stageReview: parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly stageReview: ControlWorkspaceStageReview }
    ) => {
      try {
        applyWorkspaceStageReviewInDb(
          writeTxAsWorkspaceDb(input.workspaceId, ctx.tx),
          input.stageReview
        );
        return { ok: true as const };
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
      input: { readonly workspaceId: string; readonly decision: ControlWorkspaceReviewDecision }
    ) => {
      try {
        return applyWorkspaceReviewDecisionInDb(
          writeTxAsWorkspaceDb(input.workspaceId, ctx.tx),
          input.decision
        );
      } catch (error: unknown) {
        return mapFilesError(error, 'execute');
      }
    },
  },
  reviewFinish: {
    kind: 'write',
    op: 'files.review.finish',
    families: ['workspace'],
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
      value as {
        readonly review: StagedWorkspaceReview;
        readonly workspaceApplyResult: WorkspaceApplyResult;
      },
    answer: {
      requested: (_ctx, input: { readonly finish: ControlWorkspaceReviewFinish }) =>
        input.finish.reviewId,
      key: (result: { readonly review: StagedWorkspaceReview }) => result.review.id,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly finish: ControlWorkspaceReviewFinish }
    ) => {
      try {
        const db = writeTxAsWorkspaceDb(input.workspaceId, ctx.tx);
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
      project: (tx, input: { readonly workspaceId: string }, { receipt }) => {
        const storedReceipt = receipt as StoredIdempotencyReceipt;
        const record = listWorkspaceReconciliationRecords(tx, input.workspaceId).find(
          (candidate) => candidate.id === storedReceipt.responseId
        );
        if (!record) {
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
      checkPriorEffectOnMiss: () => undefined,
    },
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly reconciliationRecordId: string;
        readonly decision: WorkspaceRecoveryDecision;
        readonly decidedAt: string;
      }
    ): void => {
      try {
        resolveWorkspaceReconciliationRecord({
          tx: ctx.tx,
          workspaceId: input.workspaceId,
          reconciliationRecordId: input.reconciliationRecordId,
          decision: input.decision,
          decidedAt: input.decidedAt,
          workerOutputManifests: listWorkerOutputManifests(ctx.tx, input.workspaceId),
        });
      } catch (error: unknown) {
        mapFilesError(error, 'execute');
      }
    },
  },
  syncList: {
    kind: 'read',
    op: 'files.sync.list',
    families: ['workspace'],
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
      input: { readonly workspaceId: string; readonly query: FilesSyncListQuery }
    ):
      | WorkspaceSyncReviewItem[]
      | WorkspaceSyncReviewItem
      | FilesSyncReviewDecisionContext
      | WorkspaceInputSnapshot[]
      | WorkspaceMaterializationRecord[]
      | BackendWorkspaceHandle[]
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
        switch (input.query.kind) {
          case 'reviews':
            return listWorkspaceSyncReviews(db, input.workspaceId);
          case 'review':
            return getWorkspaceSyncReview(db, input.workspaceId, input.query.reviewId);
          case 'review-decision-context': {
            const review = getWorkspaceSyncReview(db, input.workspaceId, input.query.reviewId);
            if (!review) return null;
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
            };
          }
          case 'input-snapshots':
            return listWorkspaceInputSnapshots(ctx.tx, input.workspaceId);
          case 'materializations':
            return listWorkspaceMaterializationRecords(ctx.tx, input.workspaceId);
          case 'backend-handles':
            return listBackendWorkspaceHandles(ctx.tx, input.workspaceId);
          case 'output-manifests':
            return listWorkerOutputManifests(ctx.tx, input.workspaceId);
          case 'change-sets':
            return listWorkspaceChangeSets(ctx.tx, input.workspaceId);
          case 'staged-reviews':
            return listWorkspaceSyncReviews(db, input.workspaceId).map((item) => item.review);
          case 'apply-results':
            return listWorkspaceApplyResults(db, input.workspaceId);
          case 'apply-result':
            return getWorkspaceApplyResult(db, input.workspaceId, input.query.applyResultId);
          case 'apply-plans':
            return listWorkspaceApplyPlans(db, input.workspaceId);
          case 'reconciliations':
            return listWorkspaceReconciliationRecords(ctx.tx, input.workspaceId);
          case 'quarantines':
            return listWorkspaceQuarantineRecords(ctx.tx, input.workspaceId);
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
            const turnRow = ctx.tx.get<{ readonly record_json: string }>(
              'SELECT record_json FROM control_turns WHERE id = ? AND thread_id = ?',
              query.turnId,
              query.threadId
            );
            if (!turnRow) {
              throw new OperationError(
                'recovery_required',
                'Original Turn for Workspace capture attachment is missing.',
                409
              );
            }
            const turnRecord = JSON.parse(turnRow.record_json) as Record<string, unknown>;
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
        }
      } catch (error: unknown) {
        return mapFilesError(error, 'read');
      }
    },
  },
  artifactImport: {
    kind: 'write',
    op: 'files.artifact.import',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ArtifactImportPayloadSchema.safeParse(
        (payload as { import?: unknown } | null)?.import
      );
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'artifact-import',
          stage: 'validate',
        });
      }
      return { caller, import: parsed.data };
    },
    bindSubject: (input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> }) =>
      `workspace:${input.import.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly import: z.infer<typeof ArtifactImportPayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.import.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly artifactId: string; readonly artifactVersion: 1 },
    answer: {
      requested: (_ctx, input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> }) =>
        input.import.artifactId,
      key: (result: { readonly artifactId: string }) => result.artifactId,
      project: (
        tx,
        input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> },
        { receipt }
      ) => {
        const storedReceipt = receipt as StoredIdempotencyReceipt;
        const head = tx.get<{ readonly content_digest: string }>(
          `SELECT content_digest FROM artifact_version_heads
           WHERE artifact_id = ? AND accepted_version_id = 1`,
          storedReceipt.responseId
        );
        if (
          storedReceipt.responseId !== input.import.artifactId ||
          head?.content_digest !== input.import.contentDigest
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Files',
            check: 'artifact-import-replay',
            stage: 'replay',
          });
        }
        return { artifactId: input.import.artifactId, artifactVersion: 1 as const };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.import',
      keyFromInput: (input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> }) => ({
        requestId: `artifact.import:${input.import.requestId}`,
        scope: { actorId: input.import.actorId, workspaceId: input.import.workspaceId },
        semanticInput: {
          title: input.import.title,
          mediaType: input.import.mediaType,
          contentDigest: input.import.contentDigest,
          byteLength: input.import.byteLength,
        },
        responseKind: 'artifact',
        responseId: input.import.artifactId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: StorageCaller;
          readonly import: z.infer<typeof ArtifactImportPayloadSchema>;
        }
      ) => authorizeWorkspaceCaller(ctx, input.import.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        tx,
        input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> }
      ) => {
        const existing = tx.get<{ readonly ok: number }>(
          'SELECT 1 AS ok FROM artifact_version_heads WHERE artifact_id = ? LIMIT 1',
          input.import.artifactId
        );
        if (existing) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Files',
            check: 'artifact-import-prior',
            stage: 'receipt',
          });
        }
      },
    },
    handler: (
      ctx,
      input: { readonly import: z.infer<typeof ArtifactImportPayloadSchema> }
    ): void => {
      try {
        ctx.tx.run(
          `INSERT INTO artifact_version_heads (
             artifact_id, accepted_version_id, previous_version_id, content_digest,
             command_key, input_hash, thread_id, turn_id, reference_id
           ) VALUES (?, 1, 0, ?, ?, ?, NULL, NULL, NULL)`,
          input.import.artifactId,
          input.import.contentDigest,
          input.import.commandKey,
          input.import.inputHash
        );
      } catch (error: unknown) {
        mapFilesError(error, 'execute');
      }
    },
  },
});

/** History-backed Artifact version commit operation: atomically records Turn, artifact-reference Item, and head row. */
export const artifactLineageStorageOperations = defineOwnerStorageOperations('History', {
  artifactVersionCommit: {
    kind: 'write',
    op: 'files.artifact.version-commit',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    effects: (
      _ctx,
      input: { readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema> }
    ) => [
      { object: 'Turn', subjectKey: { id: input.commit.turnId }, endsIn: ['Completed'] },
      { object: 'Item', subjectKey: { id: input.commit.referenceId }, endsIn: ['Complete'] },
    ],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ArtifactVersionCommitPayloadSchema.safeParse(
        (payload as { commit?: unknown } | null)?.commit
      );
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'artifact-version-commit',
          stage: 'validate',
        });
      }
      return { caller, commit: parsed.data };
    },
    bindSubject: (input: { readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema> }) =>
      `workspace:${input.commit.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.commit.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly artifactId: string; readonly version: number },
    answer: {
      requested: (
        _ctx,
        input: { readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema> }
      ) => input.commit.artifactId,
      key: (result: { readonly artifactId: string }) => result.artifactId,
      project: (
        tx,
        input: { readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema> },
        { receipt }
      ) => {
        const storedReceipt = receipt as StoredIdempotencyReceipt;
        const nextVersion = input.commit.expectedArtifactVersion + 1;
        const head = tx.get<{ readonly content_digest: string }>(
          `SELECT content_digest FROM artifact_version_heads
           WHERE artifact_id = ? AND accepted_version_id = ?`,
          storedReceipt.responseId,
          nextVersion
        );
        if (
          storedReceipt.responseId !== input.commit.artifactId ||
          head?.content_digest !== input.commit.contentDigest
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Files',
            check: 'artifact-version-replay',
            stage: 'replay',
          });
        }
        return { artifactId: input.commit.artifactId, version: nextVersion };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.version-commit',
      keyFromInput: (input: {
        readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema>;
      }) => ({
        requestId: `${input.commit.command}:${input.commit.requestId}`,
        scope: {
          actorId: input.commit.actorId,
          workspaceId: input.commit.workspaceId,
          threadId: input.commit.threadId,
          artifactId: input.commit.artifactId,
        },
        semanticInput: {
          expectedArtifactVersion: input.commit.expectedArtifactVersion,
          contentDigest: input.commit.contentDigest,
          inputHash: input.commit.inputHash,
        },
        responseKind: 'artifact',
        responseId: input.commit.artifactId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: StorageCaller;
          readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema>;
        }
      ) => authorizeWorkspaceCaller(ctx, input.commit.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        tx,
        input: { readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema> }
      ) => {
        const existing = tx.get<{ readonly ok: number }>(
          'SELECT 1 AS ok FROM artifact_version_heads WHERE command_key = ? LIMIT 1',
          input.commit.commandKey
        );
        if (existing) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Files',
            check: 'artifact-version-prior',
            stage: 'receipt',
          });
        }
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly commit: z.infer<typeof ArtifactVersionCommitPayloadSchema>;
      }
    ): void => {
      try {
        const owner = { kind: 'workspace' as const, workspaceId: input.commit.workspaceId };
        const thread = readThreadRow(ctx.tx, owner, input.commit.threadId);
        if (!thread || !mayReadThreadRecord(thread.thread, input.caller)) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'artifact-thread',
            stage: 'execute',
          });
        }
        const latest = ctx.tx.get<{ readonly version: number | null }>(
          'SELECT MAX(accepted_version_id) AS version FROM artifact_version_heads WHERE artifact_id = ?',
          input.commit.artifactId
        );
        const currentVersion = latest?.version ?? 0;
        if (currentVersion === 0) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Files',
            check: 'artifact-missing',
            stage: 'execute',
          });
        }
        if (currentVersion !== input.commit.expectedArtifactVersion) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Files',
            check: 'artifact-version-conflict',
            stage: 'execute',
          });
        }
        const nextVersion = input.commit.expectedArtifactVersion + 1;
        const writer: HistoryWriter = {
          tx: ctx.tx,
          owner,
          contentRoot: input.commit.contentRoot,
          requestId: input.commit.requestId,
          now: ctx.now,
        };
        createTurn(writer, thread, {
          turn: {
            id: input.commit.turnId,
            owner,
            threadId: input.commit.threadId,
            triggerActor: input.commit.actor,
            triggerSource: { kind: 'user-input', summary: null },
            error: null,
            agentId: null,
            agentProfileId: null,
            configVersion: null,
            startedAt: ctx.now,
            completedAt: null,
            durationMs: null,
          },
          preview: input.commit.title,
          start: true,
          captureCoverage: null,
        });
        const referenceItem: Item = {
          id: input.commit.referenceId,
          owner,
          threadId: input.commit.threadId,
          turnId: input.commit.turnId,
          type: 'artifact-reference',
          status: 'completed',
          artifactId: input.commit.artifactId,
          artifactVersion: nextVersion,
          lastMutationRequestId: input.commit.requestId,
          title: input.commit.title,
          summary: input.commit.summary,
          createdAt: ctx.now,
          completedAt: ctx.now,
        };
        endTurn(writer, input.commit.turnId, {
          outcome: 'completed',
          completedAt: ctx.now,
          items: [referenceItem],
        });
        ctx.tx.run(
          `INSERT INTO artifact_version_heads (
             artifact_id, accepted_version_id, previous_version_id, content_digest,
             command_key, input_hash, thread_id, turn_id, reference_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.commit.artifactId,
          nextVersion,
          input.commit.expectedArtifactVersion,
          input.commit.contentDigest,
          input.commit.commandKey,
          input.commit.inputHash,
          input.commit.threadId,
          input.commit.turnId,
          input.commit.referenceId
        );
      } catch (error: unknown) {
        mapFilesError(error, 'execute');
      }
    },
  },
});

/** Storage operation bundles that Files registers in the storage worker. */
export const filesStorageBundles: readonly SealedStorageOperationBundle[] = [
  materialStorageOperations,
  filesSyncStorageOperations,
  artifactLineageStorageOperations,
];
