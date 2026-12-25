import { ApiCallError, createRequestId } from '@openkit/core-client';
import { workspaceSyncReviewPatchBytes } from '@openkit/protocol/retained';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useOptionalCoreClient } from '../../../app/core-client';
import { Badge, Button, InlineAlert, StatusLight, type StatusTone } from '../../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../../primitives/inline-output';
import { workspaceSyncKeys, workspaceSyncStatusLabel } from '../../workspace-sync/data';
import {
  ComparisonNote,
  FilesHereNow,
  filesComparison,
  filesHereNowLabel,
  PATCH_WORDS,
} from '../../workspace-sync/files-comparison';
import { chatKeys, type TurnWorkspaceChanges, useTurnWorkspaceChanges } from '../data';

function reviewStatusTone(status: string): StatusTone {
  switch (status) {
    case 'accepted':
      return 'positive';
    case 'rejected':
    case 'blocked':
      return 'negative';
    case 'pending':
    case 'needs_refinement':
      return 'notice';
    default:
      return 'neutral';
  }
}

function decisionErrorCopy(error: unknown): string {
  if (error instanceof ApiCallError) {
    if (error.code === 'review_superseded') {
      return 'This review was replaced by a newer change. Open the latest change to decide.';
    }
    if (error.code === 'slot_collection_active') {
      return error.message || 'Cannot accept while another run still has uncollected files.';
    }
    if (error.code === 'base_changed') {
      return 'These files changed since the review was collected. Reload to check the latest state.';
    }
    if (error.code === 'workspace_access_denied' || error.status === 403) {
      return 'You do not have permission to decide on these changes.';
    }
    if (error.code === 'recovery_required') {
      return 'Workspace changes need recovery before a decision can be recorded.';
    }
  }
  return "Couldn't record that decision. Try again.";
}

function pathStatusLabel(status: string): string {
  if (status === 'reverted') return 'Reverted';
  return workspaceSyncStatusLabel(status);
}

function unavailableCauseCopy(cause: string | null): string {
  switch (cause) {
    case 'credential_in_files':
      return 'Changed files were withheld because a credential was found in the output.';
    case 'workspace_too_large':
      return 'Changed files were not collected because the workspace exceeded the size limit.';
    case 'collection_failed':
      return 'Changed files could not be collected for this run.';
    default:
      return 'Changed files are unavailable for this run.';
  }
}

function decodePatchText(patchPayload: TurnWorkspaceChanges['patchPayload']): string | null {
  if (!patchPayload) return null;
  if (patchPayload.text) return patchPayload.text;
  try {
    return new TextDecoder().decode(workspaceSyncReviewPatchBytes(patchPayload));
  } catch {
    return null;
  }
}

/** The collected paths. Without a comparison a path claims no change. */
function PathList({
  label,
  entries,
  compared,
}: {
  label: string;
  entries: readonly (
    | TurnWorkspaceChanges['turnChangedPaths'][number]
    | TurnWorkspaceChanges['changedPaths'][number]
  )[];
  compared: boolean;
}) {
  return (
    <ul className="flex min-w-0 flex-col gap-1.5" aria-label={label}>
      {entries.map((entry) => (
        <li
          key={entry.path}
          className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 text-xs"
        >
          <span className="min-w-0 break-all font-mono text-fg">{entry.path}</span>
          <span className="flex shrink-0 items-center gap-1">
            {compared ? <Badge tone="neutral">{pathStatusLabel(entry.status)}</Badge> : null}
            {entry.binary ? <Badge tone="neutral">binary</Badge> : null}
            {compared &&
            entry.oldPermissions &&
            entry.newPermissions &&
            entry.oldPermissions !== entry.newPermissions ? (
              <span className="font-mono text-fg-muted">
                {entry.oldPermissions}→{entry.newPermissions}
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function TurnChangesPanelConnected({
  workspaceId,
  threadId,
  turnId,
  hideWhenEmpty,
}: {
  workspaceId: string;
  threadId: string;
  turnId: string;
  hideWhenEmpty: boolean;
}) {
  const client = useOptionalCoreClient();
  const queryClient = useQueryClient();
  const { failed: disconnected } = useConnection();
  const query = useTurnWorkspaceChanges(workspaceId, threadId, turnId, true);
  const [diffOpen, setDiffOpen] = useState(false);

  const decide = useMutation({
    mutationFn: async (input: { reviewId: string; decision: 'accepted' | 'rejected' }) => {
      if (!client) throw new Error('Client unavailable');
      return client.operations['sync.review-decide']({
        workspaceId,
        reviewId: input.reviewId,
        decision: input.decision,
        requestId: createRequestId(),
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: chatKeys.turnChanges(workspaceId, threadId, turnId),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceSyncKeys.projection(workspaceId),
        }),
        queryClient.invalidateQueries({
          queryKey: ['attention', workspaceId],
        }),
      ]);
    },
    retry: false,
  });

  if (query.isPending) {
    return hideWhenEmpty ? null : (
      <section className="mt-3" aria-label="Changed files">
        <h3 className="text-xs font-bold text-fg">Changed files</h3>
        <p className="mt-1 text-xs text-fg-muted">Loading changed files…</p>
      </section>
    );
  }

  if (query.isError) {
    return (
      <section className="mt-3" aria-label="Changed files">
        <h3 className="text-xs font-bold text-fg">Changed files</h3>
        <div className="mt-2">
          <InlineAlert
            message="Couldn't load changed files."
            onRetry={() => void query.refetch()}
          />
        </div>
      </section>
    );
  }

  const data: TurnWorkspaceChanges | undefined = query.data;
  if (!data) return null;

  if (data.status === 'unavailable') {
    return (
      <section className="mt-3" aria-label="Changed files">
        <h3 className="text-xs font-bold text-fg">Changed files</h3>
        <p className="mt-1 text-xs text-fg-muted">{unavailableCauseCopy(data.unavailableCause)}</p>
      </section>
    );
  }

  if (data.status !== 'changed') {
    return hideWhenEmpty ? null : (
      <section className="mt-3" aria-label="Changed files">
        <h3 className="text-xs font-bold text-fg">Changed files</h3>
        <p className="mt-1 text-xs text-fg-muted">No file changes were recorded for this run.</p>
      </section>
    );
  }

  const busy = decide.isPending || query.isFetching || disconnected;
  const review = data.review;
  const isSuperseded = review?.status === 'pending' && Boolean(review.superseded);
  const patchText = decodePatchText(data.patchPayload);
  const comparison = filesComparison(data.comparisonScope);
  const { view } = comparison;
  const compared = view === 'changes';
  const heading = {
    changes: 'Changed files',
    'files-here-now': 'Files here now',
    'recorded-patch': 'Recorded patch',
  }[view];
  const turnPaths = data.turnChangedPaths ?? [];
  const cumulativePaths = data.changedPaths ?? [];
  const showSeparateCumulative =
    compared &&
    data.turnAttribution === 'exact' &&
    turnPaths.length > 0 &&
    cumulativePaths.length > 0 &&
    (turnPaths.length !== cumulativePaths.length ||
      turnPaths.some((entry, idx) => entry.path !== cumulativePaths[idx]?.path));
  const reviewFilesCount =
    data.diffSummary?.filesChanged ??
    (cumulativePaths.length > 0 ? cumulativePaths.length : turnPaths.length);
  const turnFilesCount = data.turnAttribution === 'exact' ? turnPaths.length : reviewFilesCount;
  const additions = data.diffSummary?.additions ?? 0;
  const deletions = data.diffSummary?.deletions ?? 0;

  return (
    <section
      className="mt-3 flex min-w-0 flex-col gap-2 rounded-ok-md border border-border bg-layer-1 p-3"
      aria-label={heading}
      data-testid="turn-changes-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-bold text-fg">{heading}</h3>
          {view === 'recorded-patch' || (data.isDirectoryEmpty && !compared) ? null : (
            <Badge tone="neutral">
              {!compared
                ? filesHereNowLabel(cumulativePaths.length)
                : showSeparateCumulative
                  ? `${turnFilesCount} ${turnFilesCount === 1 ? 'file' : 'files'} in this run`
                  : data.turnAttribution === 'unavailable_prior_turn'
                    ? `${reviewFilesCount} ${reviewFilesCount === 1 ? 'file' : 'files'} in review`
                    : `${turnFilesCount} ${turnFilesCount === 1 ? 'file' : 'files'}`}
            </Badge>
          )}
          {showSeparateCumulative ? (
            <Badge tone="neutral">{reviewFilesCount} total in review</Badge>
          ) : null}
          {compared && (additions > 0 || deletions > 0) ? (
            <span className="font-mono text-xs text-fg-muted">
              +{additions} -{deletions}
              {showSeparateCumulative || data.turnAttribution === 'unavailable_prior_turn'
                ? ' in review'
                : ''}
            </span>
          ) : null}
        </div>
        {data.sourceKind === 'git' ? (
          <Badge tone="neutral">Git · read-only</Badge>
        ) : isSuperseded ? (
          <Badge tone="neutral">Replaced by a later change</Badge>
        ) : review ? (
          <StatusLight tone={reviewStatusTone(review.status)}>
            {workspaceSyncStatusLabel(review.status)}
          </StatusLight>
        ) : null}
      </div>

      {data.isDirectoryEmpty ? (
        <p className="text-xs text-fg-muted">
          The directory is empty now.
          {view === 'files-here-now'
            ? ' After a restore, OpenKit does not know which files were there before.'
            : null}
        </p>
      ) : null}
      {view === 'files-here-now' && data.isDirectoryEmpty ? null : (
        <ComparisonNote comparison={comparison} onRetry={() => void query.refetch()} />
      )}

      {compared && data.turnAttribution === 'unavailable_prior_turn' ? (
        <p className="text-xs text-fg-muted">
          An earlier run&apos;s files were unavailable, so OpenKit cannot tell which run made each
          change below.
        </p>
      ) : null}

      {data.sourceKind === 'git' ? (
        <p className="text-xs text-fg-muted">
          Git changes are read-only here. Publish them through a pull request.
        </p>
      ) : isSuperseded ? (
        <p className="text-xs text-fg-muted">
          Replaced by a later change. Decide on the latest review instead.
        </p>
      ) : review?.status === 'pending' ? (
        <p className="text-xs text-fg-muted">
          {
            {
              changes: 'Review these non-Git changes before accepting or rejecting them.',
              'files-here-now': 'Read these files before accepting or rejecting them.',
              'recorded-patch': 'Read the recorded patch before accepting or rejecting it.',
            }[view]
          }
        </p>
      ) : review?.status === 'accepted' ? (
        <p className="text-xs text-fg-muted">
          Accepted. Later runs will compare against these files.
        </p>
      ) : review?.status === 'rejected' ? (
        <p className="text-xs text-fg-muted">
          Rejected. The files stay in the Worker&apos;s directory and come back in the next review
          unless they are changed.
        </p>
      ) : null}

      {review && review.previouslyRefused && review.previouslyRefused.paths.length > 0 ? (
        <p className="text-xs text-fg-muted" data-testid="previously-refused-notice">
          {!compared
            ? 'Files that were rejected before: '
            : review.previouslyRefused.paths.length === 1
              ? 'Includes a previously rejected change: '
              : 'Includes previously rejected changes: '}
          <span className="font-mono">{review.previouslyRefused.paths.join(', ')}</span>. Accepting
          this review accepts{' '}
          {
            {
              changes: 'the full diff',
              'files-here-now': 'all files',
              'recorded-patch': 'the full recorded patch',
            }[view]
          }{' '}
          shown.
        </p>
      ) : null}

      {compared && data.turnAttribution === 'exact' && turnPaths.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          {showSeparateCumulative ? (
            <p className="text-xs font-medium text-fg">Changed in this run</p>
          ) : null}
          <PathList label="Changed file list" entries={turnPaths} compared />
        </div>
      ) : null}

      {cumulativePaths.length > 0 &&
      (!compared ||
        data.turnAttribution !== 'exact' ||
        showSeparateCumulative ||
        turnPaths.length === 0) ? (
        <div className="flex min-w-0 flex-col gap-1">
          {showSeparateCumulative ? (
            <p className="text-xs font-medium text-fg-muted">
              All unaccepted changes in this review
            </p>
          ) : null}
          <PathList
            label={
              view === 'files-here-now'
                ? 'Files here now'
                : view === 'recorded-patch'
                  ? 'Files in the recorded patch'
                  : showSeparateCumulative
                    ? 'Cumulative review file list'
                    : 'Changed file list'
            }
            entries={cumulativePaths}
            compared={compared}
          />
        </div>
      ) : null}

      {patchText ? (
        <div className="min-w-0">
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={diffOpen}
            onPress={() => setDiffOpen((open) => !open)}
          >
            {`${diffOpen ? 'Hide' : 'View'} ${PATCH_WORDS[view].patch}`}
          </Button>
          {diffOpen ? (
            <div className="mt-2 max-w-full overflow-x-auto rounded-ok-md border border-border bg-layer-2 p-2">
              {capInlineOutput(
                utf8ByteLength(patchText),
                view === 'files-here-now' ? (
                  <FilesHereNow patch={patchText} />
                ) : (
                  <pre className="whitespace-pre font-mono text-xs text-fg">{patchText}</pre>
                )
              )}
            </div>
          ) : null}
        </div>
      ) : cumulativePaths.length > 0 ? (
        <p className="text-xs text-fg-muted">{PATCH_WORDS[view].none}</p>
      ) : null}

      {decide.isError ? (
        <InlineAlert
          message={decisionErrorCopy(decide.error)}
          onRetry={() => {
            decide.reset();
            void query.refetch();
          }}
        />
      ) : null}

      {data.sourceKind === 'non_git' && review ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
          {review.status === 'pending' && !isSuperseded && review.canDecide ? (
            <>
              <Button
                size="sm"
                variant="accent"
                isDisabled={busy}
                onPress={() => decide.mutate({ reviewId: review.reviewId, decision: 'accepted' })}
              >
                Accept changes
              </Button>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={busy}
                onPress={() => decide.mutate({ reviewId: review.reviewId, decision: 'rejected' })}
              >
                Reject changes
              </Button>
            </>
          ) : null}
          <Link
            to={`/workspace-changes?workspace=${encodeURIComponent(workspaceId)}`}
            className="text-xs text-accent-content underline"
          >
            Open workspace changes
          </Link>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Displays collected Worker file changes and optional non-Git accept/reject controls for one Turn.
 */
export function TurnChangesPanel({
  workspaceId,
  threadId,
  turnId,
  hideWhenEmpty = true,
}: {
  workspaceId: string | null;
  threadId: string | null;
  turnId: string;
  hideWhenEmpty?: boolean;
}) {
  const client = useOptionalCoreClient();
  if (!client || !workspaceId || !threadId) return null;
  if (typeof client.operations?.['sync.turn-changes'] !== 'function') return null;
  return (
    <TurnChangesPanelConnected
      workspaceId={workspaceId}
      threadId={threadId}
      turnId={turnId}
      hideWhenEmpty={hideWhenEmpty}
    />
  );
}
