import { ApiCallError, type GetArtifactResponse } from '@openkit/core-client';
import { useEffect, useRef, useState } from 'react';
import { TextField as AriaTextField, Label, Text, TextArea } from 'react-aria-components';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import { useSurfaceParams } from '../../app/route-params';
import {
  ArtifactRow,
  Button,
  Card,
  EmptyState,
  Eyebrow,
  InlineAlert,
  Skeleton,
  StatusLight,
} from '../../primitives';
import { useArtifactVersion } from '../artifacts/data';
import {
  classifiedThreadPath,
  threadPath,
  threadRouteState,
  useConversationNavigation,
} from '../chat/data';
import { useMaterialProposalText, useWorkspaceMaterialRevision } from '../material/data';
import { MaterialRangeFeedback } from '../material/MaterialRangeFeedback';
import { ProposalReview } from '../material/ProposalReview';
import type { AttentionRow } from '../workspace/data';
import {
  type ArtifactReview,
  type ArtifactReviewDecisionInput,
  useArtifact,
  useArtifactReviews,
  useCurrentWorkspaceId,
  useSelectArtifactCandidate,
  useSubmitArtifactReview,
} from './data';

/**
 * Artifact review surface (board 12) for exact proposal comparison and decisions.
 *
 * The server-owned Review is the only displayed lifecycle authority; mutation
 * responses never advance local state, and disconnected writes remain visible but disabled.
 */
export function ArtifactReviewScreen() {
  const {
    workspaceId: routeWorkspaceId = '',
    threadId = '',
    artifactId = '',
  } = useSurfaceParams('artifact-review');
  const workspaceId = useCurrentWorkspaceId(routeWorkspaceId);
  const [params] = useSearchParams();
  const version = params.get('version');
  const reviewId = params.get('review');
  if (
    params.getAll('version').length > 1 ||
    params.getAll('review').length > 1 ||
    reviewId === '' ||
    (version !== null && (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))))
  )
    return (
      <InlineAlert message="This review address is invalid. Open the review again from Needs you." />
    );
  return (
    <div className="@container/review h-full min-h-0 overflow-y-auto">
      <ReviewContent
        workspaceId={workspaceId}
        artifactId={artifactId}
        reviewId={reviewId}
        artifactVersion={version === null ? null : Number(version)}
        backToGoal={threadPath(routeWorkspaceId, threadId)}
      />
    </div>
  );
}

type ReviewSource = Extract<AttentionRow['source'], { type: 'artifact_review' }>;

/** Embedded reviews use the row's own Workspace without switching the active Workspace. */
export function ArtifactReviewPanel({
  source,
  blocked = false,
}: {
  source: ReviewSource;
  blocked?: boolean;
}) {
  return <ReviewContent {...source} blocked={blocked} />;
}

function ReviewContent({
  workspaceId,
  artifactId,
  reviewId,
  artifactVersion,
  threadId,
  turnId,
  backToGoal,
  blocked = false,
}: {
  workspaceId: string | null;
  artifactId: string;
  reviewId: string | null;
  artifactVersion: number | null;
  threadId?: string;
  turnId?: string;
  backToGoal?: string;
  blocked?: boolean;
}) {
  const artifact = useArtifact(workspaceId, artifactId);
  const reviews = useArtifactReviews(workspaceId, artifactId);
  const addressed = reviewId !== null || artifactVersion !== null;
  const candidates = reviews.data?.filter(
    (item) =>
      item.workspaceId === workspaceId &&
      item.artifactId === artifactId &&
      (reviewId === null || item.reviewId === reviewId) &&
      (artifactVersion === null || item.artifactVersion === artifactVersion) &&
      (threadId === undefined || item.sourceThreadId === threadId) &&
      (turnId === undefined || item.sourceTurnId === turnId)
  );
  const review = addressed
    ? candidates?.length === 1
      ? candidates[0]
      : null
    : (candidates?.find((item) => item.decision === null) ?? candidates?.at(-1));
  const loadedHead =
    artifact.data && artifact.data.id === artifactId && artifact.data.workspaceId === workspaceId
      ? artifact.data
      : null;
  const headIsExact = Boolean(
    review &&
      loadedHead &&
      loadedHead.version === review.artifactVersion &&
      loadedHead.contentDigest === review.contentDigest
  );
  const exactVersion = useArtifactVersion(
    workspaceId ?? '',
    artifactId,
    review?.artifactVersion ?? 1,
    Boolean(
      workspaceId &&
        artifactId &&
        review &&
        loadedHead &&
        artifact.isSuccess &&
        !reviews.isError &&
        !headIsExact
    )
  );

  if (!workspaceId || reviews.isLoading || artifact.isLoading) {
    return (
      <div className="mx-auto w-full max-w-[960px] px-6 py-8" aria-busy="true">
        <Skeleton lines={6} />
      </div>
    );
  }

  const sourceUnavailable = reviews.isError || artifact.isError || !loadedHead;
  const refresh = () => {
    void reviews.refetch();
    void artifact.refetch();
    if (review && !headIsExact && !sourceUnavailable) void exactVersion.refetch();
  };
  if (!review && (sourceUnavailable || addressed)) {
    return (
      <div className="mx-auto w-full max-w-[960px] px-6 py-8">
        <InlineAlert
          message={
            sourceUnavailable
              ? "Couldn't load this artifact review."
              : 'This review is unavailable. Check the original request.'
          }
          onRetry={refresh}
        />
      </div>
    );
  }

  if (!review) {
    return (
      <div className="mx-auto w-full max-w-[960px] px-6 py-8">
        <EmptyState
          icon="file"
          title="No artifact review"
          hint="This artifact has no review history yet."
        />
      </div>
    );
  }

  const retained = !headIsExact && exactVersion.isSuccess ? exactVersion.data.artifact : null;

  let exactArtifact: GetArtifactResponse | null = null;
  if (headIsExact && loadedHead) exactArtifact = loadedHead;
  else if (retained?.contentDigest === review.contentDigest) exactArtifact = retained;

  return (
    <ExactArtifactReview
      key={JSON.stringify([
        workspaceId,
        artifactId,
        review.reviewId,
        review.artifactVersion,
        review.contentDigest,
        review.materialProposal,
      ])}
      workspaceId={workspaceId}
      backToGoal={backToGoal}
      blocked={
        blocked ||
        reviews.isFetching ||
        artifact.isFetching ||
        (!headIsExact && exactVersion.isFetching)
      }
      loadingVersion={!headIsExact && exactVersion.isLoading}
      artifactId={artifactId}
      review={review}
      sourceUnavailable={sourceUnavailable}
      exactArtifact={exactArtifact}
      onRefresh={refresh}
    />
  );
}

const verdicts = [
  ['accepted', 'Accept'],
  ['needs_refinement', 'Request refinement'],
  ['redo', 'Redo'],
  ['rejected', 'Reject'],
  ['deferred', 'Defer'],
] as const;

/** Keeps transient feedback and command retry identity within one exact reviewed candidate. */
function ExactArtifactReview({
  workspaceId,
  backToGoal,
  blocked,
  loadingVersion,
  artifactId,
  review,
  sourceUnavailable,
  exactArtifact,
  onRefresh,
}: {
  workspaceId: string;
  backToGoal?: string;
  blocked: boolean;
  loadingVersion: boolean;
  artifactId: string;
  review: ArtifactReview;
  sourceUnavailable: boolean;
  exactArtifact: GetArtifactResponse | null;
  onRefresh: () => void;
}) {
  const client = useCoreClient();
  const navigate = useNavigate();
  const navigation = useConversationNavigation(workspaceId);
  const sourceDestination =
    review.sourceThreadId === null
      ? null
      : classifiedThreadPath(
          workspaceId,
          review.sourceThreadId,
          navigation.isSuccess ? navigation.data : undefined
        );
  const { checking, failed: disconnected } = useConnection();
  const [feedback, setFeedback] = useState('');
  const [reason, setReason] = useState('');
  const [rangeFeedback, setRangeFeedback] = useState<NonNullable<
    ArtifactReviewDecisionInput['rangeFeedback']
  > | null>(null);
  const decide = useSubmitArtifactReview(workspaceId, artifactId, review.artifactVersion);
  const select = useSelectArtifactCandidate(
    workspaceId,
    artifactId,
    review.artifactVersion,
    review.contentDigest
  );
  const outcome = useRef<HTMLDivElement>(null);
  const submitted = useRef(false);
  useEffect(() => {
    if (submitted.current && review.decision && outcome.current) {
      submitted.current = false;
      outcome.current.focus();
    }
  }, [review.decision]);
  const proposal = review.materialProposal;
  const base = useWorkspaceMaterialRevision(
    workspaceId,
    proposal?.materialId ?? null,
    proposal?.baseRevisionId ?? null
  );
  const fileProposal = Boolean(proposal && exactArtifact?.content.format === 'file');
  const proposalText = useMaterialProposalText(workspaceId, fileProposal ? exactArtifact : null);
  const conflict =
    decide.error instanceof ApiCallError &&
    decide.error.status === 409 &&
    decide.error.code === 'conflict';
  if (sourceUnavailable)
    return (
      <div className="mx-auto w-full max-w-[960px] px-6 py-8">
        <InlineAlert message="Couldn't load this artifact review." onRetry={onRefresh} />
      </div>
    );
  if (loadingVersion) return <Skeleton lines={6} />;
  if (review.decision === null && !exactArtifact)
    return (
      <InlineAlert
        message="This review is unavailable. Recovery is required before a decision can be recorded."
        onRetry={onRefresh}
      />
    );
  if (proposal && base.isError)
    return (
      <InlineAlert
        message="Couldn't load the recorded Material base."
        onRetry={() => void base.refetch()}
      />
    );
  const exactBase =
    proposal &&
    base.data &&
    base.data.revision.workspaceId === workspaceId &&
    base.data.revision.materialId === proposal.materialId &&
    base.data.revision.revisionId === proposal.baseRevisionId &&
    base.data.revision.contentDigest === proposal.baseContentDigest
      ? base.data.revision
      : null;
  if (proposal && base.data && !exactBase)
    return (
      <InlineAlert
        message="The recorded Material base does not match this Review."
        onRetry={() => void base.refetch()}
      />
    );
  const baseUnavailable = Boolean(proposal && !exactBase);
  const proposalUnavailable =
    fileProposal && (proposalText.isPending || proposalText.isError || proposalText.isFetching);
  const candidateUnavailable = !exactArtifact || !review.sourceThreadId;
  const trimmedFeedback = feedback.trim();
  const writeBlocked =
    blocked ||
    checking ||
    disconnected ||
    decide.isPending ||
    select.isPending ||
    baseUnavailable ||
    proposalUnavailable;
  const reviewStatusText =
    review.decision === 'accepted'
      ? 'Approved'
      : review.decision === 'rejected'
        ? 'Rejected'
        : review.decision === 'deferred'
          ? 'Paused'
          : review.decision === 'redo'
            ? 'In progress'
            : 'Needs review';
  const decisionEvidence =
    review.decision === 'accepted'
      ? 'Accepted'
      : review.decision === 'rejected'
        ? 'Rejected'
        : review.decision === 'deferred'
          ? 'Deferred'
          : review.decision === 'needs_refinement'
            ? 'Needs refinement'
            : review.decision === 'redo'
              ? 'Redo'
              : null;
  const Heading = backToGoal ? 'h1' : 'h2';
  const reviewStatus = (
    <>
      <StatusLight
        tone={
          review.decision === 'accepted'
            ? 'positive'
            : review.decision === 'rejected'
              ? 'negative'
              : review.decision === 'redo'
                ? 'informative'
                : review.decision === null || review.decision === 'needs_refinement'
                  ? 'notice'
                  : 'neutral'
        }
      >
        {reviewStatusText}
      </StatusLight>
      <p className="text-xs text-fg-muted">
        Version {review.artifactVersion} · {review.contentDigest}
      </p>
    </>
  );

  /** Submits one exact decision without projecting the mutation response. */
  const submitDecision = (decision: ArtifactReviewDecisionInput['decision']) => {
    submitted.current = true;
    const input: ArtifactReviewDecisionInput = trimmedFeedback
      ? { decision, feedback: trimmedFeedback }
      : { decision };
    decide.mutate(rangeFeedback ? { ...input, rangeFeedback } : input);
  };

  return (
    <div className="flex min-w-0 flex-col @4xl/review:h-full @4xl/review:flex-row">
      <div
        className={
          backToGoal ? 'min-w-0 p-6 @4xl/review:flex-1 @4xl/review:overflow-y-auto' : 'min-w-0 py-4'
        }
      >
        <div className="mx-auto mb-4 max-w-[760px]">
          {backToGoal ? (
            <Link
              to={`${backToGoal}?lens=plan`}
              state={threadRouteState('goal')}
              className="text-xs font-medium text-accent hover:underline"
            >
              ← Back to goal
            </Link>
          ) : null}
          <Heading className="mt-4 text-title font-heading text-fg-strong">
            {exactArtifact?.title ?? 'Artifact review'}
          </Heading>
          <p className="mt-1 text-xs text-fg-muted">Review version {review.artifactVersion}</p>
        </div>
        {exactArtifact?.content.format === 'file' && !proposal ? (
          <Card className="mx-auto max-w-[760px]">
            <section aria-label="Original file" className="flex flex-col gap-3">
              <Eyebrow>Original file</Eyebrow>
              <p className="text-sm text-fg">
                {exactArtifact.content.mediaType} · {exactArtifact.content.byteLength} bytes
              </p>
              <p className="text-sm text-fg">Version {review.artifactVersion}</p>
              <p className="font-mono text-xs text-fg-muted">{review.contentDigest}</p>
              <p className="text-sm text-fg-muted">
                Review the original file. A text comparison is not available.
              </p>
              <a
                className="text-sm font-medium text-accent hover:underline"
                href={client.artifactFiles.browserDownloadUrl({
                  workspaceId,
                  artifactId,
                  artifactVersion: review.artifactVersion,
                })}
              >
                Download original
              </a>
            </section>
          </Card>
        ) : (
          <ProposalReview
            workspaceId={workspaceId}
            review={review}
            artifact={exactArtifact}
            conflict={conflict}
            onRefresh={onRefresh}
          />
        )}
        {review.decision === null && exactBase ? (
          <MaterialRangeFeedback
            revision={exactBase}
            value={rangeFeedback}
            onChange={setRangeFeedback}
            isDisabled={writeBlocked || decide.isUncertain}
          />
        ) : null}
        {review.rangeFeedback ? (
          <section
            aria-label="Recorded feedback range"
            className="mx-auto mt-5 max-w-[760px] text-sm text-fg"
          >
            <Eyebrow>Recorded feedback range</Eyebrow>
            <p>
              {review.rangeFeedback.materialId} · {review.rangeFeedback.revisionId}
            </p>
            <p className="font-mono text-xs">{review.rangeFeedback.contentDigest}</p>
            <p>
              Original UTF-16 offsets {review.rangeFeedback.start}–{review.rangeFeedback.end}
            </p>
            <pre className="whitespace-pre-wrap font-sans">{review.rangeFeedback.originalText}</pre>
          </section>
        ) : null}
      </div>

      <aside
        aria-label="Provenance and review"
        className="flex min-w-0 flex-col items-stretch gap-4 border-t border-separator bg-layer-1 p-4 @4xl/review:w-72 @4xl/review:shrink-0 @4xl/review:overflow-y-auto @4xl/review:border-t-0 @4xl/review:border-l"
      >
        <div>
          <Eyebrow>Provenance</Eyebrow>
          <dl className="mt-2 flex flex-col gap-2 text-sm">
            <div>
              <dt className="text-xs text-fg-muted">Thread</dt>
              <dd className="font-medium text-fg">{review.sourceThreadId ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">Turn</dt>
              <dd className="font-medium text-fg">{review.sourceTurnId ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">Agent</dt>
              <dd className="font-medium text-fg">{review.sourceAgentId ?? '—'}</dd>
            </div>
          </dl>
        </div>

        <div>
          <Eyebrow>Artifact</Eyebrow>
          <div className="mt-2">
            <ArtifactRow name={exactArtifact?.title ?? 'Artifact review'} />
          </div>
        </div>

        <div>
          <Eyebrow>Review gate</Eyebrow>
          {review.decision === null ? (
            <div className="mt-2 flex flex-col gap-2">{reviewStatus}</div>
          ) : (
            <div
              ref={outcome}
              tabIndex={-1}
              role="status"
              aria-label="Artifact review"
              className="mt-2 flex flex-col gap-2 focus-visible:outline-2 focus-visible:outline-focus"
            >
              {reviewStatus}
            </div>
          )}

          {review.decision === null && decide.isError && !conflict ? (
            <InlineAlert
              message="The review decision could not be confirmed. Inspect the review or retry the same decision."
              onRetry={onRefresh}
            />
          ) : null}
          {decide.isPending ? (
            <p role="status" className="mt-2 text-sm text-fg-muted">
              Recording review decision.
            </p>
          ) : null}
          {baseUnavailable ? (
            <p role="status" className="mt-2 text-sm text-fg-muted">
              The recorded Material base is unavailable.
            </p>
          ) : null}
          {review.decision === null ? (
            <div className="mt-3 flex flex-col gap-2">
              <p className="text-sm text-fg-muted">Awaiting decision.</p>
              {checking || disconnected ? (
                <p className="text-sm text-fg-muted">
                  Review actions are read-only while the connection is unavailable.
                </p>
              ) : null}
              <AriaTextField
                value={feedback}
                onChange={setFeedback}
                isDisabled={writeBlocked || decide.isUncertain}
                className="flex flex-col gap-1"
              >
                <Label className="ok-field-label text-fg-muted">Review feedback</Label>
                <TextArea
                  rows={3}
                  className="min-h-20 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                />
                <Text slot="description" className="text-xs text-fg-muted">
                  Required for refinement and redo. Both start a follow-up Turn.
                </Text>
              </AriaTextField>
              <div className="flex flex-wrap gap-3 pointer-coarse:gap-3.5">
                {verdicts.map(([decision, label]) => (
                  <Button
                    key={decision}
                    size="sm"
                    variant={
                      decision === 'accepted' ? (backToGoal ? 'accent' : 'primary') : 'secondary'
                    }
                    onPress={() => submitDecision(decision)}
                    isDisabled={
                      writeBlocked ||
                      (decide.isUncertain && decide.variables?.decision !== decision) ||
                      ((decision === 'needs_refinement' || decision === 'redo') && !trimmedFeedback)
                    }
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>
          ) : (
            <dl className="mt-3 flex flex-col gap-2 text-sm">
              <div>
                <dt className="text-xs text-fg-muted">Decision</dt>
                <dd className="font-medium text-fg">{decisionEvidence}</dd>
              </div>
              <div>
                <dt className="text-xs text-fg-muted">Decided by</dt>
                <dd className="font-medium text-fg">{review.decisionActorId}</dd>
              </div>
              <div>
                <dt className="text-xs text-fg-muted">Decided at</dt>
                <dd className="font-medium text-fg">{review.decidedAt}</dd>
              </div>
              {review.feedback ? (
                <div>
                  <dt className="text-xs text-fg-muted">Feedback</dt>
                  <dd className="font-medium text-fg">{review.feedback}</dd>
                </div>
              ) : null}
              {review.followUpTurnId ? (
                <div>
                  <dt className="text-xs text-fg-muted">Follow-up turn</dt>
                  <dd className="font-medium text-fg">{review.followUpTurnId}</dd>
                </div>
              ) : null}
              {review.appliedMaterialRevisionId ? (
                <div>
                  <dt className="text-xs text-fg-muted">Applied revision</dt>
                  <dd className="font-medium text-fg">{review.appliedMaterialRevisionId}</dd>
                </div>
              ) : null}
            </dl>
          )}
        </div>
        <section
          aria-label="Candidate choice"
          className="flex flex-col gap-3 pointer-coarse:gap-3.5"
        >
          <Eyebrow>Candidate choice</Eyebrow>
          <div aria-live="polite">
            {review.candidateSelections?.length ? (
              <p className="text-sm text-fg">Candidate selected.</p>
            ) : null}
            {(review.candidateSelections ?? []).map((choice) => (
              <div key={choice.requestId} className="text-sm text-fg">
                <p>{choice.actorId}</p>
                <p className="text-xs text-fg-muted">{choice.selectedAt}</p>
                {choice.reason ? <p>{choice.reason}</p> : null}
              </div>
            ))}
          </div>
          <AriaTextField
            value={reason}
            onChange={setReason}
            isDisabled={writeBlocked || candidateUnavailable || select.isUncertain}
            className="flex flex-col gap-1"
          >
            <Label className="ok-field-label text-fg-muted">Selection reason</Label>
            <TextArea
              rows={3}
              className="min-h-20 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
            />
            <Text slot="description" className="text-xs text-fg-muted">
              Optional. Selection records a choice and starts no work.
            </Text>
          </AriaTextField>
          <Button
            size="sm"
            className="self-start"
            variant="secondary"
            isDisabled={writeBlocked || candidateUnavailable}
            onPress={() => select.mutate(reason.trim() || undefined)}
          >
            Select candidate
          </Button>
          {select.isPending ? (
            <p role="status" className="text-sm text-fg-muted">
              Recording candidate choice.
            </p>
          ) : null}
          {select.isError ? (
            <InlineAlert
              message={
                select.error instanceof ApiCallError &&
                (select.error.code === 'stale' || select.error.status === 404)
                  ? 'This exact candidate is unavailable. Refresh the review.'
                  : 'Candidate selection could not be confirmed. Inspect the review or retry the same choice.'
              }
              onRetry={onRefresh}
            />
          ) : null}
          <Button
            size="sm"
            className="self-start"
            variant="secondary"
            isDisabled={
              writeBlocked ||
              !exactArtifact ||
              !sourceDestination ||
              !review.candidateSelections?.length
            }
            onPress={() => {
              if (!review.sourceThreadId || !exactArtifact || !sourceDestination) return;
              navigate(sourceDestination, {
                state: {
                  candidateInput: {
                    workspaceId,
                    threadId: review.sourceThreadId,
                    artifactId,
                    artifactVersion: review.artifactVersion,
                    contentDigest: review.contentDigest,
                  },
                },
              });
            }}
          >
            Use in next Turn
          </Button>
          <p className="text-xs text-fg-muted">
            Use adds the selected candidate to the source conversation draft. Choose Send there to
            start a Turn.
          </p>
        </section>
      </aside>
    </div>
  );
}
