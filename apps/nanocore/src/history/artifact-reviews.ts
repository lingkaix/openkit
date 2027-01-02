import type {
  ArtifactReviewView,
  SubmitArtifactReviewDecisionResponse,
} from '@openkit/protocol/retained';
import { openArtifactContent } from '../files/artifacts.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import {
  artifactReviewStorageOperations,
  type DecideArtifactReviewInput,
  type OpenArtifactReview,
  type SelectReviewCandidateInput,
} from './artifact-review-storage-operations.js';
import type { WorkspaceHistoryScope } from './work-history.js';
import { connectArtifacts, readArtifact } from './workspace-artifacts.js';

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
 *
 * @param followUp Prepares that Turn. It runs only for a new decision, because a repeat gets the first
 *   answer also when the same request would be refused by now.
 */
export async function decideArtifactReview(
  scope: WorkspaceHistoryScope,
  input: Omit<DecideArtifactReviewInput, Scoped | 'followUp'>,
  followUp: () => Promise<DecideArtifactReviewInput['followUp']> = async () => null
): Promise<DecidedReview> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  const decision = { ...request, contentRoot, ...input, followUp: null };
  const found = await client.findReplay(target, ops.decide, decision, options);
  if (found) return { response: found.value, replayed: true };
  await requireExactContent(scope, input);
  const { value, replayed } = await client.write(
    target,
    ops.decide,
    { ...decision, followUp: await followUp() },
    options
  );
  return { response: value, replayed };
}

/** Refuses a decision about a version whose stored bytes are not the ones that its Review names. */
async function requireExactContent(
  scope: WorkspaceHistoryScope,
  { artifactId, artifactVersion }: Pick<DecideArtifactReviewInput, 'artifactId' | 'artifactVersion'>
): Promise<void> {
  const record = await readArtifact(scope, artifactId, artifactVersion);
  try {
    (await openArtifactContent(scope, record)).destroy();
  } catch (cause) {
    scope.signal?.throwIfAborted();
    throw new OperationError(
      'recovery_required',
      'The stored file of this version is damaged. The Review is still open.',
      409,
      { cause }
    );
  }
}
