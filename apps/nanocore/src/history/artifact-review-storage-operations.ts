import {
  type ActorRef,
  ActorRefSchema,
  ArtifactIdSchema,
  type ArtifactVersionRecord,
  deriveEntityId,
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
  type SubmitArtifactReviewDecisionResponse,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { MAX_ARTIFACT_MATERIAL_TEXT_BYTES, readArtifactFileText } from '../files/file-records.js';
import {
  assertWorkspaceMaterialRange,
  queueProposalBase,
  saveWorkspaceMaterialRevision,
} from '../files/materials.js';
import { WORKER_TURN_ADMISSION_READS, workerTurnAdmission } from '../goals/goal-task-admission.js';
import type {
  StorageReadContext,
  StorageReadTx,
  StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { authorizeWorkspaceCaller } from '../storage/storage-caller.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import {
  type ArtifactReviewRecord,
  addReviewJudgement,
  iterateOpenArtifactReviewRecords,
  listArtifactReviewsForArtifact,
  readArtifactReview,
  recordArtifactReviewDecision,
  reviewIdOf,
  withMaterial,
} from './artifact-review-records.js';
import {
  parseArtifactCommand,
  refuseArtifact,
  requireArtifactVersion,
} from './artifact-storage-operations.js';
import { currentArtifactVersion } from './artifact-version-records.js';
import {
  type ArtifactRequest,
  artifactReference,
  artifactRequestShape,
  isReviewBackingArtifact,
  mayReadArtifact,
  parseArtifactInput,
} from './artifacts.js';
import { putItems } from './history-items.js';
import { readThreadRow } from './history-records.js';
import {
  admitWorkerTurn,
  admitWorkerTurnEffects,
  parseWorkerTurnFacts,
  type WorkerTurnFacts,
} from './turn-command-operations.js';

type Artifact = ArtifactVersionRecord['artifact'];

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
        ? listArtifactReviewsForArtifact(ctx.tx, input.artifactId).map(projectArtifactReview)
        : refuseArtifact('not_found', 'artifact'),
  },
  listOpen: {
    ...shared,
    kind: 'read',
    op: 'history.artifact-review.list-open',
    validateInput: (payload: unknown) =>
      parseArtifactInput(z.strictObject(artifactRequestShape), payload),
    validateOutput: (value: unknown) => value as OpenArtifactReview[],
    handler: (ctx: StorageReadContext, input: ArtifactRequest): OpenArtifactReview[] => {
      const open: OpenArtifactReview[] = [];
      for (const row of iterateOpenArtifactReviewRecords(ctx.tx)) {
        const { reviewId, artifactId, artifactVersion, ...review } = row;
        const { sourceThreadId: threadId, sourceTurnId: turnId, createdAt } = review;
        // Only the current version of an output can still be decided.
        if (
          !threadId ||
          !turnId ||
          currentArtifactVersion(ctx.tx, artifactId) !== artifactVersion ||
          isReviewBackingArtifact(ctx.tx, artifactId) ||
          !mayReadArtifact(ctx.tx, input, artifactId)
        )
          continue;
        const { artifact } = requireArtifactVersion(ctx.tx, input, artifactId, artifactVersion);
        const { title, summary } = artifact;
        const version = { reviewId, artifactId, artifactVersion, threadId, turnId };
        open.push({ ...version, title, summary, createdAt });
      }
      return open;
    },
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
      recordArtifactReviewDecision(ctx.tx, {
        artifactId: input.artifactId,
        artifactVersion: input.artifactVersion,
        decision: input.decision,
        decisionActorId: deciderOf(input.actor).id,
        decisionRequestId: input.requestId,
        feedback: input.feedback,
        rangeFeedback: input.rangeFeedback,
        decidedAt: ctx.now,
        appliedMaterialRevisionId: revisionId,
        followUpTurnId: turnId,
      });
    },
  },
});
