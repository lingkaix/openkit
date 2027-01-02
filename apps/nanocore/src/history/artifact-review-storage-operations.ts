import {
  type ActorRef,
  ActorRefSchema,
  ArtifactIdSchema,
  type ArtifactVersionRecord,
  deriveEntityId,
  readRetainedV1,
  responsibleUserIdForActor,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type ArtifactMaterialProposal,
  type ArtifactReviewDecision,
  ArtifactReviewDecisionSchema,
  type ArtifactReviewRangeFeedback,
  ArtifactReviewRangeFeedbackSchema,
  type ArtifactReviewView,
  type JudgementRecord,
  JudgementRecordSchema,
  type SubmitArtifactReviewDecisionResponse,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { MAX_ARTIFACT_MATERIAL_TEXT_BYTES, readArtifactFileText } from '../files/file-records.js';
import {
  assertWorkspaceMaterialRange,
  getWorkspaceMaterial,
  getWorkspaceMaterialRevision,
  mapMaterialErrorToStorageRefusal,
  queueProposalBase,
  saveWorkspaceMaterialRevision,
} from '../files/materials.js';
import { WORKER_TURN_ADMISSION_READS, workerTurnAdmission } from '../goals/goal-task-admission.js';
import type {
  StorageReadContext,
  StorageReadTx,
  StorageWriteContext,
  StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { authorizeWorkspaceCaller } from '../storage/storage-caller.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import { StoredArtifactReviewV1Schema } from './artifact-review-v1.js';
import {
  type ArtifactRequest,
  artifactReference,
  artifactRequestShape,
  isReviewBackingArtifact,
  mayReadArtifact,
  parseArtifactCommand,
  parseArtifactInput,
  refuseArtifact,
  requireArtifactVersion,
} from './artifact-storage-operations.js';
import { currentArtifactVersion } from './artifact-version-records.js';
import { putItems } from './history-items.js';
import { readThreadRow } from './history-records.js';
import {
  admitWorkerTurn,
  admitWorkerTurnEffects,
  parseWorkerTurnFacts,
  type WorkerTurnFacts,
} from './turn-command-operations.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** One stored Review, with the request that decided it and with every field that a reader ignores. */
export type ArtifactReviewRecord = z.output<typeof StoredArtifactReviewV1Schema> & {
  readonly decisionRequestId: string | null;
};

interface ReviewRow {
  readonly schemaVersion: number;
  readonly proposalMaterialId: string | null;
  readonly proposalBaseRevisionId: string | null;
  readonly proposalBaseContentDigest: string | null;
  readonly rangeFeedbackJson: string | null;
  readonly judgementsJson: string;
  readonly decisionRequestId: string | null;
  readonly [column: string]: string | number | null;
}

const SELECT_REVIEW = `SELECT schema_version AS schemaVersion,
  workspace_id AS workspaceId, review_id AS reviewId, artifact_id AS artifactId,
  artifact_version AS artifactVersion, content_digest AS contentDigest,
  source_thread_id AS sourceThreadId, source_turn_id AS sourceTurnId,
  source_agent_id AS sourceAgentId, proposal_material_id AS proposalMaterialId,
  proposal_base_revision_id AS proposalBaseRevisionId,
  proposal_base_content_digest AS proposalBaseContentDigest,
  decision, decision_actor_id AS decisionActorId, decision_request_id AS decisionRequestId,
  feedback, range_feedback AS rangeFeedbackJson, judgements AS judgementsJson,
  decided_at AS decidedAt, follow_up_turn_id AS followUpTurnId,
  applied_material_revision_id AS appliedMaterialRevisionId, created_at AS createdAt
FROM artifact_reviews`;

/** Reads a stored Review. A row that no longer has the shape of a Review needs recovery. */
function readRow(row: ReviewRow): ArtifactReviewRecord {
  try {
    const { rangeFeedbackJson, judgementsJson, decisionRequestId, ...columns } = row;
    readRetainedV1(row, (value) => value);
    const review = StoredArtifactReviewV1Schema.parse({
      ...columns,
      materialProposal:
        row.proposalMaterialId === null
          ? null
          : {
              materialId: row.proposalMaterialId,
              baseRevisionId: row.proposalBaseRevisionId,
              baseContentDigest: row.proposalBaseContentDigest,
            },
      rangeFeedback: rangeFeedbackJson === null ? null : JSON.parse(rangeFeedbackJson),
      judgements: JSON.parse(judgementsJson),
    });
    return { ...review, decisionRequestId };
  } catch (cause) {
    return refuseArtifact('recovery_required', 'artifact-review-row', { cause });
  }
}

/** Lists every Review of the Workspace, for its owner's own work and for an export. */
export function listArtifactReviewRecords(tx: StorageReadTx): ArtifactReviewRecord[] {
  return tx.all<ReviewRow>(`${SELECT_REVIEW} ORDER BY artifact_id, artifact_version`).map(readRow);
}

/** Reads the Review of one exact version, or null when that version has none. */
export function readArtifactReview(
  tx: StorageReadTx,
  artifactId: string,
  artifactVersion: number
): ArtifactReviewRecord | null {
  const row = tx.get<ReviewRow>(
    `${SELECT_REVIEW} WHERE artifact_id = ? AND artifact_version = ?`,
    artifactId,
    artifactVersion
  );
  return row ? readRow(row) : null;
}

/** What a client sees. Stored additions and the deciding request stay with their owner. */
export function projectArtifactReview(record: ArtifactReviewRecord): ArtifactReviewView {
  const { materialProposal: proposal, rangeFeedback: range } = record;
  return {
    workspaceId: record.workspaceId,
    reviewId: record.reviewId,
    artifactId: record.artifactId,
    artifactVersion: record.artifactVersion,
    contentDigest: record.contentDigest,
    sourceThreadId: record.sourceThreadId,
    sourceTurnId: record.sourceTurnId,
    sourceAgentId: record.sourceAgentId,
    materialProposal: proposal && {
      materialId: proposal.materialId,
      baseRevisionId: proposal.baseRevisionId,
      baseContentDigest: proposal.baseContentDigest,
    },
    decision: record.decision,
    decisionActorId: record.decisionActorId,
    feedback: record.feedback,
    rangeFeedback: range
      ? {
          materialId: range.materialId,
          revisionId: range.revisionId,
          contentDigest: range.contentDigest,
          start: range.start,
          end: range.end,
          originalText: range.originalText,
        }
      : null,
    judgements: record.judgements,
    candidateSelections: record.judgements
      .filter(({ kind }) => kind === 'select')
      .map(({ actor, requestId, note, recordedAt }) => ({
        actorId: actor.id,
        requestId,
        reason: note,
        selectedAt: recordedAt,
      })),
    decidedAt: record.decidedAt,
    followUpTurnId: record.followUpTurnId,
    appliedMaterialRevisionId: record.appliedMaterialRevisionId,
    createdAt: record.createdAt,
  };
}

function reviewIdOf(
  workspaceId: string,
  { artifactId, artifactVersion }: { readonly artifactId: string; readonly artifactVersion: number }
): string {
  return deriveEntityId('arev', [workspaceId, artifactId, artifactVersion]);
}

function mediaTypeOf({ content }: Artifact): string {
  switch (content.format) {
    case 'file':
      return content.mediaType;
    case 'markdown':
      return 'text/markdown';
    case 'text':
      return 'text/plain';
    case 'json':
      return 'application/json';
  }
}

/** Calls the Material owner; its refusals keep their meaning. */
function withMaterial<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return mapMaterialErrorToStorageRefusal(error, 'load');
  }
}

/**
 * Opens the Review of a version that was accepted in the same transaction, or that already exists.
 *
 * A proposal is checked here, once: its base revision must exist with that digest, and the version
 * must have the media type of the Material. Neither can change later. The caller proves that the
 * Turn received that base revision.
 */
export function createArtifactReview(
  tx: StorageWriteTx,
  { workspaceId }: ArtifactRequest,
  input: {
    readonly record: ArtifactVersionRecord;
    readonly agentId: string | null;
    readonly proposal: ArtifactMaterialProposal | null;
  }
): void {
  const { artifact, version } = input.record;
  const { proposal } = input;
  if (proposal) {
    const materials = { tx, workspaceId };
    const [material, base] = withMaterial(() => [
      getWorkspaceMaterial(materials, proposal.materialId),
      getWorkspaceMaterialRevision(materials, proposal.materialId, proposal.baseRevisionId),
    ]);
    if (
      base.contentDigest !== proposal.baseContentDigest ||
      mediaTypeOf(artifact) !== (material.kind === 'markdown' ? 'text/markdown' : 'text/plain')
    )
      refuseArtifact('invalid_request', 'material-proposal');
  }
  tx.run(
    `INSERT INTO artifact_reviews (
       schema_version, workspace_id, review_id, artifact_id, artifact_version, content_digest,
       source_thread_id, source_turn_id, source_agent_id,
       proposal_material_id, proposal_base_revision_id, proposal_base_content_digest, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    workspaceId,
    reviewIdOf(workspaceId, { artifactId: artifact.id, artifactVersion: artifact.version }),
    artifact.id,
    artifact.version,
    artifact.contentDigest,
    version.threadId,
    version.turnId,
    input.agentId,
    proposal?.materialId ?? null,
    proposal?.baseRevisionId ?? null,
    proposal?.baseContentDigest ?? null,
    artifact.updatedAt
  );
}

/** Adds a person's assessment to the Review of the version that it names. */
export function addReviewJudgement(tx: StorageWriteTx, judgement: JudgementRecord): void {
  const { target } = judgement;
  if (target.kind !== 'artifact-version') refuseArtifact('invalid_request', 'judgement-target');
  const added = tx.run(
    `UPDATE artifact_reviews SET judgements = json_insert(judgements, '$[#]', json(?))
      WHERE artifact_id = ? AND artifact_version = ? AND content_digest = ?`,
    JSON.stringify(JudgementRecordSchema.parse(judgement)),
    target.artifactId,
    target.artifactVersion,
    target.contentDigest
  );
  if (added.changes !== 1) refuseArtifact('stale', 'artifact-review');
}

/** One Review that waits for a person, with the version that it is about. */
export interface OpenArtifactReview {
  readonly reviewId: string;
  readonly artifactId: string;
  readonly artifactVersion: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly title: string;
  readonly summary: string | null;
  readonly createdAt: string;
}

const target = { artifactId: ArtifactIdSchema, artifactVersion: z.number().int().positive() };
/** A Review request may use any text as its identity. */
const command = { ...artifactRequestShape, actor: ActorRefSchema, requestId: z.string().min(1) };
const ListInput = z.strictObject({ ...artifactRequestShape, artifactId: ArtifactIdSchema });
const SelectInput = z.strictObject({
  ...command,
  ...target,
  contentDigest: z.string(),
  reason: z.string().min(1).nullable(),
});
const DecideInput = z
  .strictObject({
    ...command,
    ...target,
    decision: ArtifactReviewDecisionSchema,
    feedback: z.string().min(1).nullable(),
    rangeFeedback: ArtifactReviewRangeFeedbackSchema.nullable(),
    contentRoot: z.string().min(1),
    /** How the Agent of the version starts again. Only a request for more work has it. */
    followUp: z
      .custom<WorkerTurnFacts | null>()
      .transform((facts) => facts && parseWorkerTurnFacts(facts)),
  })
  .refine(({ decision, feedback }) => !asksForMoreWork(decision) || feedback !== null);
export type SelectReviewCandidateInput = z.input<typeof SelectInput>;
export type DecideArtifactReviewInput = z.input<typeof DecideInput>;
type Select = z.output<typeof SelectInput>;
type Decide = z.output<typeof DecideInput>;

/** Whether a decision starts another Turn of the Agent that made the version. */
export const asksForMoreWork = (decision: ArtifactReviewDecision) =>
  decision === 'needs_refinement' || decision === 'redo';

/** The Turn that a request for more work starts. */
const followUpTurnId = ({ workspaceId, artifactId, artifactVersion, requestId }: Decide) =>
  deriveEntityId('tu', [workspaceId, artifactId, artifactVersion, requestId]);

/** The Review of the current version, for a caller who may see that Artifact. */
function requireOpenTarget(tx: StorageReadTx, input: Select | Decide) {
  const { artifact } = requireArtifactVersion(tx, input, input.artifactId);
  if (isReviewBackingArtifact(tx, input.artifactId))
    refuseArtifact('conflict', 'workspace-sync-review');
  const review = readArtifactReview(tx, input.artifactId, input.artifactVersion);
  if (!review || artifact.version !== input.artifactVersion)
    refuseArtifact('stale', 'artifact-review');
  return { artifact, review };
}

/** The person who decides. An agent that acts for a person records that person's decision. */
function deciderOf(actor: ActorRef): { readonly kind: 'user'; readonly id: string } {
  const id = responsibleUserIdForActor(actor);
  return id ? { kind: 'user', id } : refuseArtifact('forbidden', 'review-actor');
}

function receiptScope(input: Select | Decide) {
  return {
    actor: input.actor,
    workspaceId: input.workspaceId,
    artifactId: input.artifactId,
    artifactVersion: String(input.artifactVersion),
  };
}

/** A range points into the exact revision that the version proposes to replace. */
function assertRange(
  tx: StorageReadTx,
  workspaceId: string,
  proposal: ArtifactMaterialProposal | null,
  range: ArtifactReviewRangeFeedback
): void {
  if (
    range.materialId !== proposal?.materialId ||
    range.revisionId !== proposal.baseRevisionId ||
    range.contentDigest !== proposal.baseContentDigest
  )
    refuseArtifact('invalid_request', 'range-feedback');
  withMaterial(() => assertWorkspaceMaterialRange({ tx, workspaceId }, range));
}

/** Saves an accepted proposal as the next revision of its Material, by the person who accepts it. */
function applyProposal(
  ctx: StorageWriteContext,
  input: Decide,
  artifact: Artifact,
  proposal: ArtifactMaterialProposal
): string {
  const { content: stored, contentDigest } = artifact;
  const content =
    stored.format === 'file'
      ? readArtifactFileText({
          workspaceRoot: input.workspaceRoot,
          artifactId: artifact.id,
          version: artifact.version,
          byteLength: stored.byteLength,
          contentDigest,
          maximumBytes: MAX_ARTIFACT_MATERIAL_TEXT_BYTES,
        })
      : stored.body;
  if (content === null) return refuseArtifact('invalid_request', 'material-text');
  return withMaterial(() =>
    saveWorkspaceMaterialRevision(
      { tx: ctx.tx, workspaceId: input.workspaceId },
      {
        acceptedAt: ctx.now,
        actor: input.actor,
        content,
        contentDigest,
        expectedRevisionId: proposal.baseRevisionId,
        materialId: proposal.materialId,
        requestId: input.requestId,
      }
    )
  ).revisionId;
}

/**
 * Starts the Agent again in the Thread of its version, with the feedback of the person. The Turn
 * points to the exact version, so the Worker gets it complete.
 */
function startFollowUp(
  ctx: StorageWriteContext,
  input: Decide,
  artifact: Artifact,
  review: ArtifactReviewRecord
): string {
  const { tx, now } = ctx;
  const { workspaceId, followUp, contentRoot, requestId, actor, caller } = input;
  const { sourceThreadId: threadId, sourceTurnId, sourceAgentId, materialProposal } = review;
  if (!threadId || !sourceTurnId || !sourceAgentId)
    return refuseArtifact('recovery_required', 'review-source');
  if (followUp?.agentId !== sourceAgentId) return refuseArtifact('stale', 'review-agent');
  const owner = { kind: 'workspace' as const, workspaceId };
  const thread = readThreadRow(tx, owner, threadId);
  if (!thread) return refuseArtifact('recovery_required', 'review-thread');
  if (materialProposal)
    withMaterial(() =>
      queueProposalBase(
        { tx, workspaceId },
        {
          threadId,
          materialId: materialProposal.materialId,
          baseRevisionId: materialProposal.baseRevisionId,
          requestId,
          acceptedAt: now,
        }
      )
    );
  const id = followUpTurnId(input);
  const writer = workerTurnAdmission(ctx, { owner, contentRoot, requestId, caller });
  admitWorkerTurn(
    writer,
    thread,
    {
      id,
      triggerActor: actor,
      triggerSource: { kind: 'approval-resolution', summary: 'Artifact Review follow-up.' },
    },
    followUp
  );
  putItems(writer, id, [artifactReference(artifact, { owner, threadId, turnId: id, at: now })]);
  return id;
}

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ workspaceId }: ArtifactRequest) => `workspace:${workspaceId}`,
  authorize: (ctx: StorageReadContext, { workspaceId, caller }: ArtifactRequest) =>
    authorizeWorkspaceCaller(ctx, workspaceId, caller),
};

const answered = {
  requested: (_ctx: StorageReadContext, input: Select | Decide) =>
    reviewIdOf(input.workspaceId, input),
  key: ({ reviewId }: { readonly reviewId: string }) => reviewId,
};

/** The Review that a repeated command answers from; its reader must still see the Artifact. */
function requireAnswered(tx: StorageReadTx, input: Select | Decide): ArtifactReviewRecord {
  requireArtifactVersion(tx, input, input.artifactId, input.artifactVersion);
  return (
    readArtifactReview(tx, input.artifactId, input.artifactVersion) ??
    refuseArtifact('recovery_required', 'artifact-review')
  );
}

/** Reads and human decisions of Artifact Reviews. */
export const artifactReviewStorageOperations = defineOwnerStorageOperations('History', {
  list: {
    ...shared,
    kind: 'read',
    op: 'history.artifact-review.list',
    validateInput: (payload: unknown) => parseArtifactInput(ListInput, payload),
    validateOutput: (value: unknown) => value as ArtifactReviewView[],
    handler: (ctx: StorageReadContext, input: z.output<typeof ListInput>) =>
      mayReadArtifact(ctx.tx, input, input.artifactId)
        ? ctx.tx
            .all<ReviewRow>(
              `${SELECT_REVIEW} WHERE artifact_id = ? ORDER BY artifact_version`,
              input.artifactId
            )
            .map((row) => projectArtifactReview(readRow(row)))
        : refuseArtifact('not_found', 'artifact'),
  },
  listOpen: {
    ...shared,
    kind: 'read',
    op: 'history.artifact-review.list-open',
    validateInput: (payload: unknown) =>
      parseArtifactInput(z.strictObject(artifactRequestShape), payload),
    validateOutput: (value: unknown) => value as OpenArtifactReview[],
    handler: (ctx: StorageReadContext, input: ArtifactRequest): OpenArtifactReview[] =>
      ctx.tx
        .all<ReviewRow>(`${SELECT_REVIEW} WHERE decision IS NULL ORDER BY created_at, review_id`)
        .flatMap((row) => {
          const { reviewId, artifactId, artifactVersion, ...review } = readRow(row);
          const { sourceThreadId: threadId, sourceTurnId: turnId, createdAt } = review;
          // Only the current version of an output can still be decided.
          if (
            !threadId ||
            !turnId ||
            currentArtifactVersion(ctx.tx, artifactId) !== artifactVersion ||
            isReviewBackingArtifact(ctx.tx, artifactId) ||
            !mayReadArtifact(ctx.tx, input, artifactId)
          )
            return [];
          const { artifact } = requireArtifactVersion(ctx.tx, input, artifactId, artifactVersion);
          const { title, summary } = artifact;
          const version = { reviewId, artifactId, artifactVersion, threadId, turnId };
          return [{ ...version, title, summary, createdAt }];
        }),
  },
  select: {
    ...shared,
    kind: 'write',
    op: 'history.artifact-review.select',
    validateInput: (payload: unknown) => parseArtifactCommand(SelectInput, payload),
    validateOutput: (value: unknown) => value as ArtifactReviewView,
    answer: {
      ...answered,
      project: (tx: StorageReadTx, input: Select) =>
        projectArtifactReview(requireAnswered(tx, input)),
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.review.select',
      keyFromInput: (input: Select) => ({
        requestId: input.requestId,
        scope: receiptScope(input),
        semanticInput: { contentDigest: input.contentDigest, reason: input.reason },
        responseKind: 'artifact_review',
        responseId: reviewIdOf(input.workspaceId, input),
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Select) => {
        const review = readArtifactReview(tx, input.artifactId, input.artifactVersion);
        const earlier = review?.judgements.find(
          ({ requestId, actor }) =>
            requestId === input.requestId && actor.id === deciderOf(input.actor).id
        );
        if (!review || !earlier) return 'never-happened';
        const { contentDigest, reason } = input;
        return compareWithEarlier(
          review.reviewId,
          {
            contentDigest: earlier.kind === 'select' ? earlier.choice.contentDigest : null,
            reason: earlier.note,
          },
          { contentDigest, reason }
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: Select): void => {
      requireOpenTarget(ctx.tx, input);
      const { artifactId, artifactVersion, contentDigest } = input;
      const choice = { artifactId, artifactVersion, contentDigest };
      addReviewJudgement(
        ctx.tx,
        writeRetainedV1({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          actor: deciderOf(input.actor),
          recordedAt: ctx.now,
          note: input.reason,
          extensions: {},
          kind: 'select' as const,
          target: { kind: 'artifact-version' as const, ...choice },
          choice,
        })
      );
    },
  },
  decide: {
    ...shared,
    kind: 'write',
    op: 'history.artifact-review.decide',
    ...WORKER_TURN_ADMISSION_READS,
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    effects: ({ tx }: StorageReadContext, input: Decide): LifecycleEffect[] => {
      const { workspaceId, artifactId, contentRoot, followUp, actor } = input;
      const review = readArtifactReview(tx, artifactId, input.artifactVersion);
      if (!followUp || !review?.sourceThreadId) return [];
      const id = followUpTurnId(input);
      return [
        ...admitWorkerTurnEffects(
          { tx, owner: { kind: 'workspace', workspaceId }, contentRoot },
          { id, threadId: review.sourceThreadId, triggerActor: actor },
          followUp
        ),
        {
          object: 'Item',
          subjectKey: { id: artifactReferenceItemId(artifactId, id) },
          endsIn: ['Complete'],
        },
      ];
    },
    validateInput: (payload: unknown) => parseArtifactCommand(DecideInput, payload),
    validateOutput: (value: unknown) => value as SubmitArtifactReviewDecisionResponse,
    answer: {
      ...answered,
      project: (tx: StorageReadTx, input: Decide): SubmitArtifactReviewDecisionResponse => {
        const review = requireAnswered(tx, input);
        return {
          reviewId: review.reviewId,
          artifactId: review.artifactId,
          artifactVersion: review.artifactVersion,
          decision:
            (review.decisionRequestId === input.requestId && review.decision) ||
            refuseArtifact('recovery_required', 'review-decision'),
          followUpTurnId: review.followUpTurnId,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.review.decide',
      keyFromInput: (input: Decide) => ({
        requestId: input.requestId,
        scope: receiptScope(input),
        semanticInput: {
          decision: input.decision,
          feedback: input.feedback,
          rangeFeedback: input.rangeFeedback,
        },
        responseKind: 'artifact_review',
        responseId: reviewIdOf(input.workspaceId, input),
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Decide) => {
        const review = readArtifactReview(tx, input.artifactId, input.artifactVersion);
        // Another person can use the same request id. A decision of theirs is not this request.
        if (
          !review ||
          review.decisionRequestId !== input.requestId ||
          review.decisionActorId !== deciderOf(input.actor).id
        )
          return 'never-happened';
        const { decision, feedback, rangeFeedback } = review;
        return compareWithEarlier(
          review.reviewId,
          { decision, feedback, rangeFeedback },
          {
            decision: input.decision,
            feedback: input.feedback,
            rangeFeedback: input.rangeFeedback,
          }
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: Decide): void => {
      const { artifact, review } = requireOpenTarget(ctx.tx, input);
      const { materialProposal: proposal } = review;
      if (review.decision !== null) refuseArtifact('stale', 'review-decision');
      if (input.rangeFeedback)
        assertRange(ctx.tx, input.workspaceId, proposal, input.rangeFeedback);
      const revisionId =
        input.decision === 'accepted' && proposal
          ? applyProposal(ctx, input, artifact, proposal)
          : null;
      if (asksForMoreWork(input.decision) !== (input.followUp !== null))
        refuseArtifact('invalid_request', 'review-follow-up');
      const turnId = input.followUp ? startFollowUp(ctx, input, artifact, review) : null;
      ctx.tx.run(
        `UPDATE artifact_reviews SET
           decision = ?, decision_actor_id = ?, decision_request_id = ?, feedback = ?,
           range_feedback = ?, decided_at = ?, applied_material_revision_id = ?, follow_up_turn_id = ?
         WHERE artifact_id = ? AND artifact_version = ? AND decision IS NULL`,
        input.decision,
        deciderOf(input.actor).id,
        input.requestId,
        input.feedback,
        input.rangeFeedback && JSON.stringify(input.rangeFeedback),
        ctx.now,
        revisionId,
        turnId,
        input.artifactId,
        input.artifactVersion
      );
    },
  },
});
