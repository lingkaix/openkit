import type { SubmitArtifactReviewDecisionResponse } from '@openkit/protocol/retained';
import { computeReadiness } from '../agents/readiness.js';
import type { CoreServices } from '../composition/core-module.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import type { DecideArtifactReviewInput } from './artifact-review-storage-operations.js';
import { decideArtifactReview, listArtifactReviews } from './artifact-reviews.js';
import type { ArtifactReviewRecord } from './artifacts.js';
import { getTurnMetadata, type WorkspaceHistoryScope } from './work-history.js';
import { readArtifact } from './workspace-artifacts.js';

type Request = Pick<
  DecideArtifactReviewInput,
  | 'actor'
  | 'requestId'
  | 'artifactId'
  | 'artifactVersion'
  | 'decision'
  | 'feedback'
  | 'rangeFeedback'
>;

/**
 * Lets a person send a version back to the Agent that made it.
 *
 * The decision and the queued Turn are stored together, so a Review that asks for more work always has
 * the Turn that does it. The Worker starts after that. A repeat of the request starts it when the first
 * call could not.
 */
export function createReviewFollowUp(
  { runtimeConfig }: Pick<CoreServices, 'runtimeConfig'>,
  turnAdmission: TurnAdmission
) {
  /** What the next Worker is told, and how it starts. Refuses before anything is stored. */
  async function prepare(
    scope: WorkspaceHistoryScope,
    request: Request,
    context: AdmittedOperationContext
  ) {
    const { artifactId, artifactVersion } = request;
    const { artifact } = await readArtifact(scope, artifactId, artifactVersion);
    const reviews = await listArtifactReviews(scope, artifactId);
    const review = reviews.find((one) => one.artifactVersion === artifactVersion);
    const stale = (message: string) => new OperationError('stale', message, 409);
    if (!review) throw stale('This version has no Review.');
    const manifest = runtimeConfig
      .current()
      .agentManifests.find(({ id }) => id === review.sourceAgentId);
    // Another Agent would not know the work, so nobody takes its place.
    if (!manifest || computeReadiness(manifest).status === 'disabled')
      throw stale('The Agent that made this version is not enabled now. The Review is still open.');
    return turnAdmission.checkWorkerTurn(
      'turn.start',
      publicOperationActor(context),
      scope.owner.workspaceId,
      {
        agentId: manifest.id,
        input: instructionOf(request, artifact.title, review.materialProposal),
      }
    );
  }

  return async (
    scope: WorkspaceHistoryScope,
    request: Request,
    context: AdmittedOperationContext
  ): Promise<SubmitArtifactReviewDecisionResponse> => {
    const { response, replayed } = await decideArtifactReview(scope, request, () =>
      prepare(scope, request, context)
    );
    const turn = await getTurnMetadata(scope, response.followUpTurnId!);
    if (!replayed || turn.status === 'pending')
      await turnAdmission.begin(
        { workspaceId: scope.owner.workspaceId, threadId: turn.threadId, turnId: turn.id },
        publicOperationActor(context),
        { requestId: request.requestId, modelId: turn.logicalModelId }
      );
    return response;
  };
}

/**
 * The Turn points to the version itself, so this says which one it is and what to do with it. It names
 * the Material of a proposal and the exact place of the feedback. The Thread can have another Material
 * by now, and the same words can stand in the text more than once.
 */
function instructionOf(
  { artifactVersion, decision, feedback, rangeFeedback: range }: Request,
  title: string,
  proposal: ArtifactReviewRecord['materialProposal']
): string {
  return [
    decision === 'redo'
      ? `Do this work again: "${title}", version ${artifactVersion}.`
      : `Improve "${title}", version ${artifactVersion}.`,
    proposal &&
      `It was proposed as the next text of the Material ${proposal.materialId}, after its revision ${proposal.baseRevisionId} with the content digest ${proposal.baseContentDigest}.`,
    feedback,
    range &&
      `The feedback is about this part of the revision ${range.revisionId}, from position ${range.start} to ${range.end} (UTF-16 offsets):\n${range.originalText}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
