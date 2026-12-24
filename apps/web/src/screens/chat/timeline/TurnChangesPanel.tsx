import { ApiCallError, createRequestId } from '@openkit/core-client';
import { workspaceSyncReviewPatchBytes } from '@openkit/protocol/retained';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useOptionalCoreClient } from '../../../app/core-client';
import { Badge, Button, InlineAlert, StatusLight, type StatusTone } from '../../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../../primitives/inline-output';
import { workspaceSyncKeys, workspaceSyncStatusLabel } from '../../workspace-sync/data';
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
      return 'warning';
    default:
      return 'neutral';
  }
}

function decisionErrorCopy(error: unknown): string {
  if (error instanceof ApiCallError) {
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
  const patchText = decodePatchText(data.patchPayload);
  const filesChanged = data.diffSummary?.filesChanged ?? data.changedPaths.length;
  const additions = data.diffSummary?.additions ?? 0;
  const deletions = data.diffSummary?.deletions ?? 0;

  return (
    <section
      className="mt-3 flex min-w-0 flex-col gap-2 rounded-ok-md border border-border bg-layer-1 p-3"
      aria-label="Changed files"
      data-testid="turn-changes-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-xs font-bold text-fg">Changed files</h3>
          <Badge tone="neutral">
            {filesChanged} {filesChanged === 1 ? 'file' : 'files'}
          </Badge>
          <span className="font-mono text-xs text-fg-muted">
            +{additions} -{deletions}
          </span>
        </div>
        {data.sourceKind === 'git' ? (
          <Badge tone="neutral">Git · read-only</Badge>
        ) : review ? (
          <StatusLight tone={reviewStatusTone(review.status)}>
            {workspaceSyncStatusLabel(review.status)}
          </StatusLight>
        ) : null}
      </div>

      {data.sourceKind === 'git' ? (
        <p className="text-xs text-fg-muted">
          Git changes are read-only here. Publish them through a pull request.
        </p>
      ) : review?.status === 'pending' ? (
        <p className="text-xs text-fg-muted">
          Review these non-Git changes before accepting or rejecting them.
        </p>
      ) : review?.status === 'accepted' ? (
        <p className="text-xs text-fg-muted">Accepted — these changes are now the baseline.</p>
      ) : review?.status === 'rejected' ? (
        <p className="text-xs text-fg-muted">Rejected — these changes were refused.</p>
      ) : null}

      <ul className="flex min-w-0 flex-col gap-1.5" aria-label="Changed file list">
        {data.changedPaths.map((entry) => (
          <li
            key={entry.path}
            className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 text-xs"
          >
            <span className="min-w-0 break-all font-mono text-fg">{entry.path}</span>
            <span className="flex shrink-0 items-center gap-1">
              <Badge tone="neutral">{workspaceSyncStatusLabel(entry.status)}</Badge>
              {entry.binary ? <Badge tone="neutral">binary</Badge> : null}
              {entry.oldPermissions &&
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

      {patchText ? (
        <div className="min-w-0">
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={diffOpen}
            onPress={() => setDiffOpen((open) => !open)}
          >
            {diffOpen ? 'Hide diff' : 'View diff'}
          </Button>
          {diffOpen ? (
            <div className="mt-2 max-w-full overflow-x-auto rounded-ok-md border border-border bg-layer-2 p-2">
              {capInlineOutput(
                utf8ByteLength(patchText),
                <pre className="whitespace-pre font-mono text-xs text-fg">{patchText}</pre>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-fg-muted">No text diff was recorded for these changes.</p>
      )}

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
          {review.status === 'pending' && review.canDecide ? (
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
