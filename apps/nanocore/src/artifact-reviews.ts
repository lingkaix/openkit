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
import { contentMount } from './storage/content-body.js';

const { ops } = artifactReviewStorageOperations;

type Scoped = 'workspaceId' | 'caller' | 'workspaceRoot' | 'contentRoot';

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

/** What a person decided. A repeat of the request brings the same answer. */
export interface DecidedReview {
  readonly response: SubmitArtifactReviewDecisionResponse;
  readonly replayed: boolean;
}

/**
 * Decides one Review once. Accepting a Material proposal also saves the next Material revision, and
 * a request for more work also admits the Turn of the Worker that does it.
 */
export async function decideArtifactReview(
  scope: WorkspaceHistoryScope,
  input: Omit<DecideArtifactReviewInput, Scoped>
): Promise<DecidedReview> {
  const { client, target, request, options } = await connectDecision(scope);
  const { value, replayed } = await client.write(
    target,
    ops.decide,
    { ...request, ...input },
    options
  );
  return { response: value, replayed };
}

/** The answer that this request got before, or null when it is a new one. */
export async function findDecidedReview(
  scope: WorkspaceHistoryScope,
  input: Omit<DecideArtifactReviewInput, Scoped>
): Promise<DecidedReview | null> {
  const { client, target, request, options } = await connectDecision(scope);
  const found = await client.findReplay(target, ops.decide, { ...request, ...input }, options);
  return found && { response: found.value, replayed: true };
}

async function connectDecision(scope: WorkspaceHistoryScope) {
  const connected = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return { ...connected, request: { ...connected.request, contentRoot } };
}
