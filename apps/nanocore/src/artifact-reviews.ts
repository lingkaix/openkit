import type {
  ArtifactReviewView,
  SubmitArtifactReviewDecisionResponse,
} from '@openkit/protocol/retained';
import {
  artifactReviewStorageOperations,
  type DecideArtifactReviewInput,
  type OpenArtifactReview,
  type SelectReviewCandidateInput,
} from './artifact-review-storage-operations.js';
import { connectArtifacts } from './artifacts.js';
import type { WorkspaceHistoryScope } from './runtime/work-history.js';

const { ops } = artifactReviewStorageOperations;

type Scoped = 'workspaceId' | 'caller' | 'workspaceRoot';

/** Lists the Reviews of one Artifact in the order of its versions. */
export async function listArtifactReviews(
  scope: WorkspaceHistoryScope,
  artifactId: string
): Promise<ArtifactReviewView[]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.list, { ...request, artifactId }, options);
}

/** Lists the Reviews that can be decided now, oldest first. */
export async function listOpenArtifactReviews(
  scope: WorkspaceHistoryScope
): Promise<OpenArtifactReview[]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.listOpen, request, options);
}

/** Records that a person chose one exact version; it neither accepts nor applies that version. */
export async function selectReviewCandidate(
  scope: WorkspaceHistoryScope,
  input: Omit<SelectReviewCandidateInput, Scoped>
): Promise<ArtifactReviewView> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  return (await client.write(target, ops.select, { ...request, ...input }, options)).value;
}

/** Decides one Review once. Accepting a Material proposal also saves the next Material revision. */
export async function decideArtifactReview(
  scope: WorkspaceHistoryScope,
  input: Omit<DecideArtifactReviewInput, Scoped>
): Promise<SubmitArtifactReviewDecisionResponse> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  return (await client.write(target, ops.decide, { ...request, ...input }, options)).value;
}
