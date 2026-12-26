import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  ArtifactIdSchema,
  UserActorRefSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type CandidateSetRecord,
  CandidateSetRecordReaderSchema,
  CandidateSetRecordSchema,
  EVALUATION_CANDIDATE_SET_MAX_CANDIDATES,
  EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS,
  type EvaluationCandidate,
  EvaluationCandidateSchema,
  EvaluationExtensionsSchema,
  EvaluationNoteSchema,
  type JudgementRecord,
  JudgementRecordReaderSchema,
  JudgementRecordSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { verifyArtifactFileDigest } from '../files/file-records.js';
import {
  appendMaterialJudgement,
  readMaterialJudgement,
} from '../files/material-range-corrections.js';
import {
  assertWorkspaceMaterialRange,
  mapMaterialErrorToStorageRefusal,
  readWorkspaceMaterialSensitivity,
} from '../files/workspace-materials.js';
import {
  addReviewJudgement,
  createArtifactReview,
  listArtifactReviewRecords,
  readArtifactReview,
} from '../history/artifact-review-storage-operations.js';
import {
  type ArtifactRequest,
  artifactRequestShape,
  artifactStore,
  isReviewBackingArtifact,
  mayReadArtifact,
} from '../history/artifact-storage-operations.js';
import { readArtifactVersion } from '../history/artifact-version-records.js';
import { readTurnRow } from '../history/history-records.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type ApprovedStorageRefusalCode,
  compareWithEarlier,
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';

const [acceptJudgement, rejectJudgement, , , rateJudgement] = JudgementRecordSchema.options;
const serverJudgementFields = {
  schemaVersion: true,
  actor: true,
  recordedAt: true,
  workspaceId: true,
  requestId: true,
} as const;
const optionalJudgementDescriptions = {
  note: EvaluationNoteSchema.nullable().default(null),
  extensions: EvaluationExtensionsSchema.default({}),
};

const EvaluationAssessmentSchema = z.discriminatedUnion('kind', [
  acceptJudgement.omit(serverJudgementFields).extend(optionalJudgementDescriptions).strict(),
  rejectJudgement.omit(serverJudgementFields).extend(optionalJudgementDescriptions).strict(),
  rateJudgement.omit(serverJudgementFields).extend(optionalJudgementDescriptions).strict(),
]);

type EvaluationAssessment = z.output<typeof EvaluationAssessmentSchema>;
type EvaluationTarget = EvaluationAssessment['target'];
type ArtifactVersionTarget = Extract<EvaluationTarget, { readonly kind: 'artifact-version' }>;

function userActorOf(actor: ActorRef): z.output<typeof UserActorRefSchema> {
  const parsed = UserActorRefSchema.safeParse(actor);
  if (!parsed.success) {
    refuseEvaluation('workspace_access_denied', 'human-actor', 'authorize');
  }
  return parsed.data;
}

const CandidateSetIdSchema = z.string().min(1);
const EvaluationRequestIdSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith('import-lineage:'), {
    message: 'requestId uses a reserved import-lineage prefix',
  });

const BaseReadSchema = z.strictObject(artifactRequestShape);
const ReadCandidateSetInputSchema = z.strictObject({
  ...artifactRequestShape,
  candidateSetId: CandidateSetIdSchema,
});

const CreateCandidateSetInputSchema = z.strictObject({
  ...artifactRequestShape,
  actor: ActorRefSchema,
  requestId: EvaluationRequestIdSchema,
  candidates: z
    .array(EvaluationCandidateSchema.strict())
    .min(2)
    .max(EVALUATION_CANDIDATE_SET_MAX_CANDIDATES),
});

const SelectCandidateSetInputSchema = z.strictObject({
  ...artifactRequestShape,
  actor: ActorRefSchema,
  candidateSetId: CandidateSetIdSchema,
  requestId: EvaluationRequestIdSchema,
  choice: EvaluationCandidateSchema.strict(),
  note: EvaluationNoteSchema.nullable(),
});

const EvaluationJudgementInputSchema = z.strictObject({
  ...artifactRequestShape,
  actor: ActorRefSchema,
  delivery: z.enum(['human', 'model']),
  requestId: z.string().min(1),
  judgement: EvaluationAssessmentSchema,
});

type ReadListInput = z.output<typeof BaseReadSchema>;
type ReadSetInput = z.output<typeof ReadCandidateSetInputSchema>;
type CreateSetInput = z.output<typeof CreateCandidateSetInputSchema>;
type SelectSetInput = z.output<typeof SelectCandidateSetInputSchema>;
type EvaluationJudgementInput = z.output<typeof EvaluationJudgementInputSchema>;

function refuseEvaluation(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'load' | 'execute' | 'replay' = 'load',
  options?: ErrorOptions
): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage }, options);
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, check: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    refuseEvaluation('invalid_request', check, 'validate');
  }
  return parsed.data;
}

function parseHumanCommand<T extends { readonly actor: ActorRef; readonly caller: StorageCaller }>(
  schema: z.ZodType<T>,
  value: unknown,
  check: string
): T {
  const parsed = parseInput(schema, value, check);
  assertActorIsCaller(parsed.actor, parsed.caller);
  userActorOf(parsed.actor);
  return parsed;
}

function assertWorkspaceRootMatchesDataRoot(
  ctx: Pick<StorageReadContext, 'dataRoot'>,
  workspaceId: string,
  workspaceRoot: string
): void {
  if (
    ctx.dataRoot !== undefined &&
    resolve(workspaceRoot) !== resolve(join(ctx.dataRoot, 'workspaces', workspaceId))
  ) {
    refuseEvaluation('invalid_request', 'workspace-root', 'validate');
  }
}

interface StoredCandidateSetRow {
  readonly candidateSetId: string;
  readonly payloadJson: string;
}

export function parseCandidateSetRow(
  workspaceId: string,
  row: StoredCandidateSetRow
): { readonly raw: Record<string, unknown>; readonly record: CandidateSetRecord } {
  let raw: unknown;
  try {
    raw = JSON.parse(row.payloadJson);
  } catch (cause) {
    refuseEvaluation('recovery_required', 'candidate-set-json', 'load', { cause });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    refuseEvaluation('recovery_required', 'candidate-set-shape', 'load');
  }
  const parsed = CandidateSetRecordReaderSchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.workspaceId !== workspaceId ||
    parsed.data.candidateSetId !== row.candidateSetId
  ) {
    refuseEvaluation('recovery_required', 'candidate-set-record', 'load');
  }
  return { raw: raw as Record<string, unknown>, record: parsed.data };
}

function readCandidateSetRow(
  tx: StorageReadTx,
  workspaceId: string,
  candidateSetId: string
): { readonly raw: Record<string, unknown>; readonly record: CandidateSetRecord } | null {
  const row = tx.get<StoredCandidateSetRow>(
    `SELECT candidate_set_id AS candidateSetId, payload_json AS payloadJson
     FROM evaluation_candidate_sets
     WHERE workspace_id = ? AND candidate_set_id = ?`,
    workspaceId,
    candidateSetId
  );
  return row ? parseCandidateSetRow(workspaceId, row) : null;
}

function readVerifiedArtifactVersion(
  store: ReturnType<typeof artifactStore>,
  artifactId: string,
  version: number
) {
  const exact = readArtifactVersion(store, artifactId, version);
  if (!exact) return null;
  if (exact.artifact.content.format === 'file') {
    try {
      verifyArtifactFileDigest({
        workspaceRoot: store.workspaceRoot,
        artifactId: exact.artifact.id,
        version: exact.artifact.version,
        byteLength: exact.artifact.content.byteLength,
        contentDigest: exact.artifact.contentDigest,
      });
    } catch (cause) {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'History', check: 'artifact-version-file-digest', stage: 'load' },
        { cause }
      );
    }
  }
  return exact;
}

/** Verifies current source audience and exact content digest (including file bytes) for every member Artifact version. */
function admitCandidates(
  tx: StorageReadTx,
  request: ArtifactRequest,
  candidates: readonly EvaluationCandidate[]
): void {
  const store = artifactStore(tx, request);
  for (const candidate of candidates) {
    if (!mayReadArtifact(tx, request, candidate.artifactId)) {
      refuseEvaluation('not_found', 'candidate-source-visibility', 'load');
    }
    const exact = readVerifiedArtifactVersion(
      store,
      candidate.artifactId,
      candidate.artifactVersion
    );
    if (!exact) {
      refuseEvaluation('not_found', 'candidate-source-version', 'load');
    }
    if (exact.artifact.contentDigest !== candidate.contentDigest) {
      refuseEvaluation('source_digest_mismatch', 'candidate-source-digest', 'load');
    }
  }
}

function isAssessmentKind(kind: JudgementRecord['kind']): boolean {
  return kind === 'accept' || kind === 'reject' || kind === 'rate';
}

/**
 * Searches all three durable Workspace judgement owners (candidate sets, Artifact reviews, and
 * Material revisions) for a prior `evaluation.judgement-add` record carrying `requestId`.
 * Fails closed on damaged owner records or duplicate conflicting matches.
 */
function findPriorWorkspaceJudgement(
  tx: StorageReadTx,
  workspaceId: string,
  requestId: string
): JudgementRecord | null {
  const matches: JudgementRecord[] = [];

  const setRows = tx.all<StoredCandidateSetRow>(
    `SELECT candidate_set_id AS candidateSetId, payload_json AS payloadJson
     FROM evaluation_candidate_sets
     WHERE workspace_id = ?
     ORDER BY rowid`,
    workspaceId
  );
  for (const row of setRows) {
    const { record } = parseCandidateSetRow(workspaceId, row);
    for (const entry of record.judgements) {
      if (entry.requestId === requestId && isAssessmentKind(entry.kind)) {
        matches.push(entry);
      }
    }
  }

  for (const review of listArtifactReviewRecords(tx)) {
    if (review.workspaceId !== workspaceId) continue;
    for (const entry of review.judgements) {
      if (entry.requestId === requestId && isAssessmentKind(entry.kind)) {
        matches.push(entry);
      }
    }
  }

  const materialRows = tx.all<{ readonly judgements: string }>(
    `SELECT judgements
     FROM workspace_material_revisions
     WHERE workspace_id = ?
     ORDER BY material_id, revision_id`,
    workspaceId
  );
  for (const row of materialRows) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.judgements);
    } catch (cause) {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'History', check: 'material-judgements-json', stage: 'load' },
        { cause }
      );
    }
    const parsed = JudgementRecordReaderSchema.array().safeParse(raw);
    if (!parsed.success) {
      refuseEvaluation('recovery_required', 'material-judgements-shape', 'load');
    }
    for (const entry of parsed.data) {
      if (entry.requestId === requestId && isAssessmentKind(entry.kind)) {
        matches.push(entry);
      }
    }
  }

  if (matches.length > 1) {
    refuseEvaluation('recovery_required', 'judgement-duplicate-request', 'replay');
  }
  return matches[0] ?? null;
}

function normalizeAssessmentBody(judgement: EvaluationAssessment) {
  return {
    kind: judgement.kind,
    target: judgement.target,
    choice: judgement.choice,
    note: judgement.note ?? null,
    extensions: judgement.extensions ?? {},
  };
}

function sameJudgementFields(
  stored: JudgementRecord,
  expected: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly actor: z.output<typeof UserActorRefSchema>;
    readonly kind: JudgementRecord['kind'];
    readonly target: JudgementRecord['target'];
    readonly choice: JudgementRecord['choice'];
    readonly note: string | null;
    readonly extensions: JudgementRecord['extensions'];
  }
): boolean {
  return (
    stored.workspaceId === expected.workspaceId &&
    stored.requestId === expected.requestId &&
    stored.kind === expected.kind &&
    isDeepStrictEqual(stored.actor, expected.actor) &&
    isDeepStrictEqual(stored.target, expected.target) &&
    isDeepStrictEqual(stored.choice, expected.choice) &&
    stored.note === expected.note &&
    isDeepStrictEqual(stored.extensions, expected.extensions)
  );
}

function admitArtifactVersionTarget(
  tx: StorageReadTx,
  request: ArtifactRequest,
  target: ArtifactVersionTarget
) {
  if (!ArtifactIdSchema.safeParse(target.artifactId).success) {
    refuseEvaluation('invalid_request', 'artifact-id', 'validate');
  }
  if (!mayReadArtifact(tx, request, target.artifactId)) {
    refuseEvaluation('not_found', 'artifact-visibility', 'load');
  }
  if (isReviewBackingArtifact(tx, target.artifactId)) {
    refuseEvaluation('conflict', 'workspace-sync-review', 'load');
  }
  const exact = readVerifiedArtifactVersion(
    artifactStore(tx, request),
    target.artifactId,
    target.artifactVersion
  );
  if (!exact) {
    refuseEvaluation('not_found', 'artifact-version', 'load');
  }
  if (exact.artifact.contentDigest !== target.contentDigest) {
    refuseEvaluation('source_digest_mismatch', 'artifact-digest', 'load');
  }
  const producingTurn =
    exact.version.threadId !== null && exact.version.turnId !== null
      ? readTurnRow(
          tx,
          { kind: 'workspace', workspaceId: request.workspaceId },
          exact.version.turnId
        )
      : null;
  if (exact.version.threadId !== null && exact.version.turnId !== null && !producingTurn) {
    refuseEvaluation('recovery_required', 'artifact-producing-turn', 'load');
  }
  const review = readArtifactReview(tx, target.artifactId, target.artifactVersion);
  if (review) {
    if (
      review.contentDigest !== exact.artifact.contentDigest ||
      review.sourceThreadId !== exact.version.threadId ||
      review.sourceTurnId !== exact.version.turnId ||
      review.sourceAgentId !== (producingTurn?.turn.agentId ?? null)
    ) {
      refuseEvaluation('recovery_required', 'artifact-review-mismatch', 'load');
    }
  } else if (
    producingTurn &&
    (producingTurn.turn.agentId !== null || producingTurn.state !== 'Completed')
  ) {
    refuseEvaluation('recovery_required', 'artifact-review-missing', 'load');
  }
  return { exact, review };
}

function withMaterialBoundary<T>(
  stage: 'validate' | 'authorize' | 'load' | 'execute' | 'replay',
  run: () => T
): T {
  try {
    return run();
  } catch (error) {
    return mapMaterialErrorToStorageRefusal(error, stage);
  }
}

function assertMaterialRangeAdmitted(
  tx: StorageReadTx,
  workspaceId: string,
  delivery: 'human' | 'model',
  target: Extract<EvaluationTarget, { readonly kind: 'material-range' }>
): void {
  const db = { workspaceId, tx };
  withMaterialBoundary('load', () => {
    if (
      delivery === 'model' &&
      readWorkspaceMaterialSensitivity(db, target.materialId) === 'restricted'
    ) {
      refuseEvaluation('sensitive_content', 'material-sensitivity', 'authorize');
    }
    assertWorkspaceMaterialRange(db, target);
  });
}

function admitJudgementTarget(tx: StorageReadTx, payload: EvaluationJudgementInput): void {
  const { target } = payload.judgement;
  if (target.kind === 'candidate-set') {
    const existing = readCandidateSetRow(tx, payload.workspaceId, target.candidateSetId);
    if (existing) {
      admitCandidates(tx, payload, existing.record.candidates);
    }
    return;
  }
  if (target.kind === 'artifact-version') {
    admitArtifactVersionTarget(tx, payload, target);
    return;
  }
  assertMaterialRangeAdmitted(tx, payload.workspaceId, payload.delivery, target);
}

const sharedWorkspace = {
  families: ['workspace'] as const,
  bindSubject: ({ workspaceId }: ArtifactRequest) => `workspace:${workspaceId}`,
  authorize: (ctx: StorageReadContext, payload: ArtifactRequest) => {
    assertWorkspaceRootMatchesDataRoot(ctx, payload.workspaceId, payload.workspaceRoot);
    return authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller);
  },
};

/** Sealed off-Main storage operations for Evaluation candidate sets and judgements. */
export const evaluationStorageOperations = defineOwnerStorageOperations('History', {
  listCandidateSets: {
    ...sharedWorkspace,
    kind: 'read',
    op: 'evaluation.candidate-set-list',
    validateInput: (value: unknown): ReadListInput =>
      parseInput(BaseReadSchema, value, 'evaluation.candidate-set-list'),
    validateOutput: (value: unknown): CandidateSetRecord[] => value as CandidateSetRecord[],
    handler: (ctx: StorageReadContext, payload: ReadListInput): CandidateSetRecord[] => {
      const rows = ctx.tx.all<StoredCandidateSetRow>(
        `SELECT candidate_set_id AS candidateSetId, payload_json AS payloadJson
         FROM evaluation_candidate_sets
         WHERE workspace_id = ?
         ORDER BY rowid`,
        payload.workspaceId
      );
      const visible: CandidateSetRecord[] = [];
      for (const row of rows) {
        const { record } = parseCandidateSetRow(payload.workspaceId, row);
        try {
          admitCandidates(ctx.tx, payload, record.candidates);
          visible.push(record);
        } catch (error) {
          if (error instanceof StorageOperationRefusalError && error.code === 'not_found') {
            continue;
          }
          throw error;
        }
      }
      return visible;
    },
  },

  readCandidateSet: {
    ...sharedWorkspace,
    kind: 'read',
    op: 'evaluation.candidate-set-read',
    validateInput: (value: unknown): ReadSetInput =>
      parseInput(ReadCandidateSetInputSchema, value, 'evaluation.candidate-set-read'),
    validateOutput: (value: unknown): CandidateSetRecord => value as CandidateSetRecord,
    handler: (ctx: StorageReadContext, payload: ReadSetInput): CandidateSetRecord => {
      const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, payload.candidateSetId);
      if (!existing) {
        refuseEvaluation('not_found', 'candidate-set', 'load');
      }
      admitCandidates(ctx.tx, payload, existing.record.candidates);
      return existing.record;
    },
  },

  createCandidateSet: {
    ...sharedWorkspace,
    kind: 'write',
    op: 'evaluation.candidate-set-create',
    validateInput: (value: unknown): CreateSetInput => {
      const parsed = parseHumanCommand(
        CreateCandidateSetInputSchema,
        value,
        'evaluation.candidate-set-create'
      );
      // Enforce distinct candidate membership and protocol bounds before opening any write.
      const probe = CandidateSetRecordSchema.safeParse(
        writeRetainedV1({
          workspaceId: parsed.workspaceId,
          candidateSetId: parsed.requestId,
          createdBy: userActorOf(parsed.actor),
          createdAt: '2026-01-01T00:00:00.000Z',
          candidates: parsed.candidates,
          judgements: [],
          extensions: {},
        })
      );
      if (!probe.success) {
        refuseEvaluation('invalid_request', 'candidate-set-distinct-members', 'validate');
      }
      return parsed;
    },
    validateOutput: (value: unknown): CandidateSetRecord => value as CandidateSetRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: CreateSetInput) => payload.requestId,
      key: (result: CandidateSetRecord) => result.candidateSetId,
      project: (tx: StorageReadTx, payload: CreateSetInput): CandidateSetRecord => {
        const userActor = userActorOf(payload.actor);
        const existing = readCandidateSetRow(tx, payload.workspaceId, payload.requestId);
        if (!existing) {
          refuseEvaluation('recovery_required', 'candidate-set-project-missing', 'replay');
        }
        admitCandidates(tx, payload, existing.record.candidates);
        if (
          !isDeepStrictEqual(existing.record.candidates, payload.candidates) ||
          !isDeepStrictEqual(existing.record.createdBy, userActor)
        ) {
          refuseEvaluation('recovery_required', 'candidate-set-project-mismatch', 'replay');
        }
        return { ...existing.record, judgements: [] };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'evaluation.candidate-set-create',
      keyFromInput: (payload: CreateSetInput) => ({
        requestId: payload.requestId,
        scope: { workspaceId: payload.workspaceId },
        semanticInput: { actor: userActorOf(payload.actor), candidates: payload.candidates },
        responseKind: 'evaluation_candidate_set',
        responseId: payload.requestId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: CreateSetInput) => {
        const decision = sharedWorkspace.authorize(ctx, payload);
        if (!decision.allowed) return decision;
        const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, payload.requestId);
        if (existing) {
          admitCandidates(ctx.tx, payload, existing.record.candidates);
        }
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: CreateSetInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const existing = readCandidateSetRow(tx, payload.workspaceId, payload.requestId);
        if (!existing) return expiredReceipt !== null ? 'unknown' : 'never-happened';
        return compareWithEarlier(
          existing.record.candidateSetId,
          { createdBy: existing.record.createdBy, candidates: existing.record.candidates },
          { createdBy: userActorOf(payload.actor), candidates: payload.candidates }
        );
      },
    },
    handler: (ctx: StorageWriteContext, payload: CreateSetInput): void => {
      const userActor = userActorOf(payload.actor);
      admitCandidates(ctx.tx, payload, payload.candidates);
      const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, payload.requestId);
      if (existing) {
        if (
          !isDeepStrictEqual(existing.record.candidates, payload.candidates) ||
          !isDeepStrictEqual(existing.record.createdBy, userActor)
        ) {
          refuseEvaluation('conflict', 'candidate-set-exists-different', 'execute');
        }
        refuseEvaluation('recovery_required', 'candidate-set-exists-unreceipted', 'execute');
      }
      const record = CandidateSetRecordSchema.parse(
        writeRetainedV1({
          workspaceId: payload.workspaceId,
          candidateSetId: payload.requestId,
          createdBy: userActor,
          createdAt: ctx.now,
          candidates: payload.candidates,
          judgements: [],
          extensions: {},
        })
      );
      ctx.tx.run(
        `INSERT INTO evaluation_candidate_sets (workspace_id, candidate_set_id, payload_json)
         VALUES (?, ?, ?)`,
        payload.workspaceId,
        payload.requestId,
        JSON.stringify(record)
      );
    },
  },

  selectCandidateSet: {
    ...sharedWorkspace,
    kind: 'write',
    op: 'evaluation.candidate-set-select',
    validateInput: (value: unknown): SelectSetInput =>
      parseHumanCommand(SelectCandidateSetInputSchema, value, 'evaluation.candidate-set-select'),
    validateOutput: (value: unknown): CandidateSetRecord => value as CandidateSetRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: SelectSetInput) => payload.candidateSetId,
      key: (result: CandidateSetRecord) => result.candidateSetId,
      project: (tx: StorageReadTx, payload: SelectSetInput): CandidateSetRecord => {
        const userActor = userActorOf(payload.actor);
        const existing = readCandidateSetRow(tx, payload.workspaceId, payload.candidateSetId);
        if (!existing) {
          refuseEvaluation('recovery_required', 'candidate-set-select-missing', 'replay');
        }
        admitCandidates(tx, payload, existing.record.candidates);
        const index = existing.record.judgements.findIndex(
          (entry) => entry.requestId === payload.requestId
        );
        const stored = existing.record.judgements[index];
        if (
          !stored ||
          !sameJudgementFields(stored, {
            workspaceId: payload.workspaceId,
            requestId: payload.requestId,
            actor: userActor,
            kind: 'select',
            target: { kind: 'candidate-set', candidateSetId: payload.candidateSetId },
            choice: payload.choice,
            note: payload.note,
            extensions: {},
          })
        ) {
          refuseEvaluation('recovery_required', 'candidate-set-select-mismatch', 'replay');
        }
        return { ...existing.record, judgements: existing.record.judgements.slice(0, index + 1) };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'evaluation.candidate-set-select',
      keyFromInput: (payload: SelectSetInput) => ({
        requestId: payload.requestId,
        scope: { workspaceId: payload.workspaceId, candidateSetId: payload.candidateSetId },
        semanticInput: {
          actor: userActorOf(payload.actor),
          choice: payload.choice,
          note: payload.note,
        },
        responseKind: 'evaluation_candidate_set',
        responseId: payload.candidateSetId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: SelectSetInput) => {
        const decision = sharedWorkspace.authorize(ctx, payload);
        if (!decision.allowed) return decision;
        const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, payload.candidateSetId);
        if (existing) {
          admitCandidates(ctx.tx, payload, existing.record.candidates);
        }
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: SelectSetInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const existing = readCandidateSetRow(tx, payload.workspaceId, payload.candidateSetId);
        const earlier = existing?.record.judgements.find(
          (entry) => entry.requestId === payload.requestId && entry.kind === 'select'
        );
        if (!existing || !earlier) return expiredReceipt !== null ? 'unknown' : 'never-happened';
        return compareWithEarlier(
          existing.record.candidateSetId,
          {
            kind: earlier.kind,
            actor: earlier.actor,
            choice: earlier.choice,
            note: earlier.note,
          },
          {
            kind: 'select',
            actor: userActorOf(payload.actor),
            choice: payload.choice,
            note: payload.note,
          }
        );
      },
    },
    handler: (ctx: StorageWriteContext, payload: SelectSetInput): void => {
      const userActor = userActorOf(payload.actor);
      const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, payload.candidateSetId);
      if (!existing) {
        refuseEvaluation('not_found', 'candidate-set', 'load');
      }
      admitCandidates(ctx.tx, payload, existing.record.candidates);
      if (
        !existing.record.candidates.some((candidate) =>
          isDeepStrictEqual(candidate, payload.choice)
        )
      ) {
        refuseEvaluation('invalid_request', 'candidate-set-choice-not-member', 'execute');
      }
      const prior = existing.record.judgements.find(
        (entry) => entry.requestId === payload.requestId
      );
      if (prior) {
        if (
          !sameJudgementFields(prior, {
            workspaceId: payload.workspaceId,
            requestId: payload.requestId,
            actor: userActor,
            kind: 'select',
            target: { kind: 'candidate-set', candidateSetId: payload.candidateSetId },
            choice: payload.choice,
            note: payload.note,
            extensions: {},
          })
        ) {
          refuseEvaluation('conflict', 'candidate-set-select-conflict', 'execute');
        }
        refuseEvaluation('recovery_required', 'candidate-set-select-unreceipted', 'execute');
      }
      if (existing.record.judgements.length >= EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS) {
        refuseEvaluation('invalid_request', 'candidate-set-judgement-capacity', 'execute');
      }
      const judgement = JudgementRecordSchema.parse(
        writeRetainedV1({
          workspaceId: payload.workspaceId,
          requestId: payload.requestId,
          actor: userActor,
          recordedAt: ctx.now,
          kind: 'select' as const,
          target: { kind: 'candidate-set' as const, candidateSetId: payload.candidateSetId },
          choice: payload.choice,
          note: payload.note,
          extensions: {},
        })
      );
      // Validate updated record before updating, while preserving unknown raw fields in payload_json.
      CandidateSetRecordSchema.parse({
        ...existing.record,
        judgements: [...existing.record.judgements, judgement],
      });
      const existingRawJudgements = Array.isArray(existing.raw.judgements)
        ? existing.raw.judgements
        : [];
      ctx.tx.run(
        `UPDATE evaluation_candidate_sets
         SET payload_json = ?
         WHERE workspace_id = ? AND candidate_set_id = ?`,
        JSON.stringify({
          ...existing.raw,
          judgements: [...existingRawJudgements, judgement],
        }),
        payload.workspaceId,
        payload.candidateSetId
      );
    },
  },

  addJudgement: {
    ...sharedWorkspace,
    kind: 'write',
    op: 'evaluation.judgement-add',
    validateInput: (value: unknown): EvaluationJudgementInput => {
      const parsed = parseHumanCommand(
        EvaluationJudgementInputSchema,
        value,
        'evaluation.judgement-add'
      );
      if (
        !EvaluationNoteSchema.nullable().safeParse(parsed.judgement.note ?? null).success ||
        !EvaluationExtensionsSchema.safeParse(parsed.judgement.extensions ?? {}).success
      ) {
        refuseEvaluation('invalid_request', 'judgement-bounds', 'validate');
      }
      return parsed;
    },
    validateOutput: (value: unknown): { readonly judgement: JudgementRecord } =>
      value as { readonly judgement: JudgementRecord },
    answer: {
      requested: (_ctx: StorageReadContext, payload: EvaluationJudgementInput) => payload.requestId,
      key: (result: { readonly judgement: JudgementRecord }) => result.judgement.requestId,
      project: (
        tx: StorageReadTx,
        payload: EvaluationJudgementInput
      ): { readonly judgement: JudgementRecord } => {
        const userActor = userActorOf(payload.actor);
        const body = normalizeAssessmentBody(payload.judgement);
        const { target } = payload.judgement;
        let stored: JudgementRecord | undefined;
        if (target.kind === 'candidate-set') {
          const existing = readCandidateSetRow(tx, payload.workspaceId, target.candidateSetId);
          if (!existing) {
            refuseEvaluation('recovery_required', 'judgement-candidate-set-missing', 'replay');
          }
          admitCandidates(tx, payload, existing.record.candidates);
          stored = existing.record.judgements.find(
            (entry) => entry.requestId === payload.requestId
          );
        } else if (target.kind === 'artifact-version') {
          const { review } = admitArtifactVersionTarget(tx, payload, target);
          stored = review?.judgements.find((entry) => entry.requestId === payload.requestId);
        } else {
          assertMaterialRangeAdmitted(tx, payload.workspaceId, payload.delivery, target);
          stored =
            withMaterialBoundary('replay', () =>
              readMaterialJudgement(
                { workspaceId: payload.workspaceId, tx },
                target,
                payload.requestId
              )
            ) ?? undefined;
        }
        if (
          !stored ||
          !sameJudgementFields(stored, {
            workspaceId: payload.workspaceId,
            requestId: payload.requestId,
            actor: userActor,
            ...body,
          })
        ) {
          refuseEvaluation('recovery_required', 'judgement-project-mismatch', 'replay');
        }
        return { judgement: stored };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'evaluation.judgement-add',
      keyFromInput: (payload: EvaluationJudgementInput) => ({
        requestId: payload.requestId,
        scope: { workspaceId: payload.workspaceId },
        semanticInput: {
          actor: userActorOf(payload.actor),
          judgement: normalizeAssessmentBody(payload.judgement),
        },
        responseKind: 'evaluation_judgement',
        responseId: payload.requestId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: EvaluationJudgementInput) => {
        const decision = sharedWorkspace.authorize(ctx, payload);
        if (!decision.allowed) return decision;
        admitJudgementTarget(ctx.tx, payload);
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: EvaluationJudgementInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const earlier = findPriorWorkspaceJudgement(tx, payload.workspaceId, payload.requestId);
        if (!earlier) return expiredReceipt !== null ? 'unknown' : 'never-happened';
        const body = normalizeAssessmentBody(payload.judgement);
        return compareWithEarlier(
          payload.requestId,
          {
            kind: earlier.kind,
            target: earlier.target,
            choice: earlier.choice,
            note: earlier.note,
            extensions: earlier.extensions,
            actor: earlier.actor,
          },
          { ...body, actor: userActorOf(payload.actor) }
        );
      },
    },
    handler: (ctx: StorageWriteContext, payload: EvaluationJudgementInput): void => {
      const userActor = userActorOf(payload.actor);
      const body = normalizeAssessmentBody(payload.judgement);
      const { target } = payload.judgement;
      const judgement = JudgementRecordSchema.parse(
        writeRetainedV1({
          workspaceId: payload.workspaceId,
          requestId: payload.requestId,
          actor: userActor,
          recordedAt: ctx.now,
          ...body,
        })
      );

      if (target.kind === 'candidate-set') {
        const existing = readCandidateSetRow(ctx.tx, payload.workspaceId, target.candidateSetId);
        if (!existing) {
          refuseEvaluation('not_found', 'candidate-set', 'load');
        }
        admitCandidates(ctx.tx, payload, existing.record.candidates);
        const prior = existing.record.judgements.find(
          (entry) => entry.requestId === payload.requestId
        );
        if (prior) {
          if (
            !sameJudgementFields(prior, {
              workspaceId: payload.workspaceId,
              requestId: payload.requestId,
              actor: userActor,
              ...body,
            })
          ) {
            refuseEvaluation('conflict', 'candidate-set-judgement-conflict', 'execute');
          }
          refuseEvaluation('recovery_required', 'candidate-set-judgement-unreceipted', 'execute');
        }
        if (existing.record.judgements.length >= EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS) {
          refuseEvaluation('invalid_request', 'candidate-set-judgement-capacity', 'execute');
        }
        CandidateSetRecordSchema.parse({
          ...existing.record,
          judgements: [...existing.record.judgements, judgement],
        });
        const existingRawJudgements = Array.isArray(existing.raw.judgements)
          ? existing.raw.judgements
          : [];
        ctx.tx.run(
          `UPDATE evaluation_candidate_sets
           SET payload_json = ?
           WHERE workspace_id = ? AND candidate_set_id = ?`,
          JSON.stringify({
            ...existing.raw,
            judgements: [...existingRawJudgements, judgement],
          }),
          payload.workspaceId,
          target.candidateSetId
        );
        return;
      }

      if (target.kind === 'artifact-version') {
        const { exact, review } = admitArtifactVersionTarget(ctx.tx, payload, target);
        const prior = review?.judgements.find((entry) => entry.requestId === payload.requestId);
        if (prior) {
          if (
            !sameJudgementFields(prior, {
              workspaceId: payload.workspaceId,
              requestId: payload.requestId,
              actor: userActor,
              ...body,
            })
          ) {
            refuseEvaluation('conflict', 'artifact-judgement-conflict', 'execute');
          }
          refuseEvaluation('recovery_required', 'artifact-judgement-unreceipted', 'execute');
        }
        if (!review) {
          createArtifactReview(ctx.tx, payload, { record: exact, agentId: null, proposal: null });
        }
        addReviewJudgement(ctx.tx, judgement);
        return;
      }

      assertMaterialRangeAdmitted(ctx.tx, payload.workspaceId, payload.delivery, target);
      withMaterialBoundary('execute', () =>
        appendMaterialJudgement({ workspaceId: payload.workspaceId, tx: ctx.tx }, judgement)
      );
    },
  },
});

function workspaceRootFor(dataRoot: string, workspaceId: string): string {
  return join(dataRoot, 'workspaces', workspaceId);
}

/** Lists every candidate set in `workspaceId` whose every member Artifact is visible to `caller`. */
export async function listCandidateSetsOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<CandidateSetRecord[]> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    evaluationStorageOperations.ops.listCandidateSets,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      workspaceRoot: workspaceRootFor(dataRoot, input.workspaceId),
    },
    { signal: input.signal }
  );
}

/** Reads one candidate set in `workspaceId` after verifying every member Artifact is visible. */
export async function readCandidateSetOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly candidateSetId: string;
    readonly caller: StorageCaller;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<CandidateSetRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    evaluationStorageOperations.ops.readCandidateSet,
    {
      workspaceId: input.workspaceId,
      candidateSetId: input.candidateSetId,
      caller: input.caller,
      workspaceRoot: workspaceRootFor(dataRoot, input.workspaceId),
    },
    { signal: input.signal }
  );
}

/** Creates an immutable ordered candidate set off Main with receipt-backed replay. */
export async function createCandidateSetOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly candidates: readonly EvaluationCandidate[];
    readonly signal?: AbortSignal | undefined;
  }
): Promise<CandidateSetRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    evaluationStorageOperations.ops.createCandidateSet,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      workspaceRoot: workspaceRootFor(dataRoot, input.workspaceId),
      actor: input.actor,
      requestId: input.requestId,
      candidates: [...input.candidates],
    },
    { signal: input.signal }
  );
  return value;
}

/** Appends one human selection to an existing candidate set off Main with receipt-backed replay. */
export async function selectCandidateSetOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly candidateSetId: string;
    readonly caller: StorageCaller;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly choice: EvaluationCandidate;
    readonly note?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<CandidateSetRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    evaluationStorageOperations.ops.selectCandidateSet,
    {
      workspaceId: input.workspaceId,
      candidateSetId: input.candidateSetId,
      caller: input.caller,
      workspaceRoot: workspaceRootFor(dataRoot, input.workspaceId),
      actor: input.actor,
      requestId: input.requestId,
      choice: input.choice,
      note: input.note ?? null,
    },
    { signal: input.signal }
  );
  return value;
}

/** Appends a human assessment across candidate-set, artifact-version, or material-range targets under one receipt key. */
export async function addEvaluationJudgementOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly actor: ActorRef;
    readonly delivery: 'human' | 'model';
    readonly requestId: string;
    readonly judgement: EvaluationAssessment;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly judgement: JudgementRecord }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    evaluationStorageOperations.ops.addJudgement,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      workspaceRoot: workspaceRootFor(dataRoot, input.workspaceId),
      actor: input.actor,
      delivery: input.delivery,
      requestId: input.requestId,
      judgement: input.judgement,
    },
    { signal: input.signal }
  );
  return value;
}
