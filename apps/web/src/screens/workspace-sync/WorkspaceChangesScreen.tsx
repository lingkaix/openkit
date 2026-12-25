import { workspaceSyncReviewPatchBytes } from '@openkit/protocol/retained';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  Eyebrow,
  InlineAlert,
  ListRow,
  Modal,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import { InlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import { filesChangedLabel } from '../chat/timeline/present';
import { useArtifact } from '../goal/data';
import {
  isWorkspaceSyncEligible,
  recoveryDecisionText,
  useCurrentWorkspaceId,
  useSubmitWorkspaceRecoveryDecision,
  useSubmitWorkspaceSyncReviewDecision,
  useWorkspaceSyncProjection,
  useWorkspaces,
  type WorkspaceRecoveryDecision,
  type WorkspaceSyncProjection,
  type WorkspaceSyncReviewDecision,
  workspaceSyncCommandError,
  workspaceSyncStatusLabel,
} from './data';
import {
  ComparisonNote,
  FilesHereNow,
  filesComparison,
  filesHereNowLabel,
  PATCH_WORDS,
} from './files-comparison';

const REVIEW_ACTIONS: ReadonlyArray<{
  label: string;
  decision: WorkspaceSyncReviewDecision;
}> = [
  { label: 'Accept', decision: 'accepted' },
  { label: 'Refine', decision: 'needs_refinement' },
  { label: 'Reject', decision: 'rejected' },
  { label: 'Block', decision: 'blocked' },
];

const RECOVERY_ACTIONS: ReadonlyArray<{
  label: string;
  decision: WorkspaceRecoveryDecision;
  outcome: string;
}> = [
  { label: 'Resume collection', decision: 'resume_collection', outcome: 'Recovered' },
  { label: 'Stage verified', decision: 'stage_verified', outcome: 'Recovered' },
  { label: 'Quarantine', decision: 'quarantine', outcome: 'Quarantined' },
  { label: 'Abandon', decision: 'abandon', outcome: 'Unrecoverable' },
];

/** Live selected-Workspace Workspace Sync review, apply, and recovery surface. */
export function WorkspaceChangesScreen() {
  const [searchParams] = useSearchParams();
  const recoveryId = searchParams.get('recovery');
  const preferredWorkspaceId = searchParams.get('workspace');
  const workspaces = useWorkspaces();
  const currentWorkspaceId = useCurrentWorkspaceId(preferredWorkspaceId);
  const workspace =
    workspaces.data?.find((candidate) => candidate.id === currentWorkspaceId) ?? null;
  const syncEligible = Boolean(workspace) && isWorkspaceSyncEligible(workspace);
  const projection = useWorkspaceSyncProjection(syncEligible && workspace ? workspace.id : null);
  const submitReview = useSubmitWorkspaceSyncReviewDecision();
  const submitRecovery = useSubmitWorkspaceRecoveryDecision();
  const { failed: disconnected } = useConnection();

  if (workspaces.isLoading || (syncEligible && projection.isLoading)) {
    return (
      <Page>
        <Skeleton lines={8} />
      </Page>
    );
  }

  if (workspaces.isError) {
    return (
      <Page>
        <WorkspaceChangesHeader />
        <InlineAlert
          message="Couldn't load workspaces."
          onRetry={() => void workspaces.refetch()}
        />
      </Page>
    );
  }

  if (!workspace || !syncEligible) {
    return (
      <Page>
        <EmptyState
          icon="file"
          title="Workspace changes is unavailable"
          hint="Create or select an eligible project Workspace."
        />
      </Page>
    );
  }

  const workspaceId = workspace.id;
  const reviewBound = submitReview.variables?.workspaceId === workspaceId;
  const recoveryBound = submitRecovery.variables?.workspaceId === workspaceId;
  const reviewPending = Boolean(submitReview.isPending && reviewBound);
  const recoveryPending = Boolean(submitRecovery.isPending && recoveryBound);
  const settling = projection.isFetching;
  const reviewBusy = reviewPending || settling || disconnected;
  const recoveryBusy = recoveryPending || settling || disconnected;
  const reviewError =
    submitReview.error && reviewBound
      ? workspaceSyncCommandError(submitReview.error, "Couldn't submit that review decision.")
      : null;
  const recoveryError =
    submitRecovery.error && recoveryBound
      ? workspaceSyncCommandError(submitRecovery.error, "Couldn't submit that recovery decision.")
      : null;

  /** Submits one review decision for this Workspace, then refetches authoritative rows. */
  async function decideReview(reviewId: string, decision: WorkspaceSyncReviewDecision) {
    try {
      await submitReview.mutateAsync({ workspaceId, reviewId, decision });
      await projection.refetch();
    } catch {
      // TanStack Query retains the typed error for an explicit read-only retry.
    }
  }

  /** Submits one recovery decision for this Workspace, then refetches authoritative rows. */
  async function decideRecovery(
    reconciliationRecordId: string,
    decision: WorkspaceRecoveryDecision
  ) {
    try {
      await submitRecovery.mutateAsync({ workspaceId, reconciliationRecordId, decision });
      await projection.refetch();
    } catch {
      // TanStack Query retains the typed error for an explicit read-only retry.
    }
  }

  /** Refetches authoritative rows without replaying a failed review command. */
  async function retryReview() {
    await projection.refetch();
    if (submitReview.variables?.workspaceId === workspaceId) submitReview.reset();
  }

  /** Refetches authoritative rows without replaying a failed recovery command. */
  async function retryRecovery() {
    await projection.refetch();
    if (submitRecovery.variables?.workspaceId === workspaceId) submitRecovery.reset();
  }

  return (
    <Page>
      <WorkspaceChangesHeader stale={disconnected || projection.isFetching} />

      {projection.isError ? (
        <InlineAlert
          message="Couldn't load workspace changes."
          onRetry={() => void projection.refetch()}
        />
      ) : null}

      {projection.data ? (
        <WorkspaceSyncSections
          data={projection.data}
          recoveryId={recoveryId}
          reviewError={reviewError}
          recoveryError={recoveryError}
          reviewBusy={reviewBusy}
          recoveryBusy={recoveryBusy}
          onReview={(reviewId, decision) => void decideReview(reviewId, decision)}
          onRecovery={(recordId, decision) => void decideRecovery(recordId, decision)}
          onRetryReview={() => void retryReview()}
          onRetryRecovery={() => void retryRecovery()}
        />
      ) : null}
    </Page>
  );
}

/**
 * Renders grouped Workspace Sync summaries and the two independent decision workflows.
 *
 * @param props Authoritative projection plus independent review and recovery handlers.
 */
function WorkspaceSyncSections({
  data,
  recoveryId,
  reviewError,
  recoveryError,
  reviewBusy,
  recoveryBusy,
  onReview,
  onRecovery,
  onRetryReview,
  onRetryRecovery,
}: {
  data: WorkspaceSyncProjection;
  recoveryId: string | null;
  reviewError: string | null;
  recoveryError: string | null;
  reviewBusy: boolean;
  recoveryBusy: boolean;
  onReview: (reviewId: string, decision: WorkspaceSyncReviewDecision) => void;
  onRecovery: (reconciliationRecordId: string, decision: WorkspaceRecoveryDecision) => void;
  onRetryReview: () => void;
  onRetryRecovery: () => void;
}) {
  const client = useCoreClient();
  const recoveryFocus = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!recoveryId || !data.recovery.some((record) => record.id === recoveryId)) return;
    recoveryFocus.current?.scrollIntoView?.({ block: 'nearest' });
  }, [recoveryId, data.recovery]);
  const [inspectedArtifactId, setInspectedArtifactId] = useState<string | null>(null);

  return (
    <>
      <section className="flex flex-col gap-3" aria-label="Reviews">
        <Eyebrow>Reviews</Eyebrow>
        {reviewError ? <InlineAlert message={reviewError} onRetry={onRetryReview} /> : null}
        {data.reviews.length === 0 ? (
          <EmptyState
            icon="file"
            title="No reviews"
            hint="Staged worker changes waiting for a decision will appear here."
          />
        ) : (
          <Card className="py-0">
            {data.reviews.map((item) => {
              const noticeableChecks = item.review.validation.filter(
                (check) => check.status !== 'passed'
              );
              const comparison = filesComparison(item.comparisonScope);
              const { view } = comparison;
              return (
                <ListRow key={item.review.id} className="w-full min-w-0 items-start">
                  <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 text-sm font-bold text-fg-strong">
                        {changedPathSummary(item.changeSet.changedPaths) || item.review.riskSummary}
                      </p>
                      <StatusLight tone={statusTone(item.review.status)}>
                        {workspaceSyncStatusLabel(item.review.status)}
                      </StatusLight>
                    </div>
                    <p className="text-sm text-fg">{item.review.riskSummary}</p>
                    {noticeableChecks.map((check) => (
                      <p key={`${check.command}:${check.status}`} className="text-sm text-fg">
                        {check.command} {check.status}
                      </p>
                    ))}
                    {item.review.status === 'pending' ? (
                      <>
                        {item.changeSet.changedPaths.map((path) => (
                          <ChangedPathPreview
                            key={path.path}
                            path={path}
                            compared={view === 'changes'}
                          />
                        ))}
                        {view === 'recorded-patch' ? null : (
                          <p className="text-sm text-fg">
                            {view === 'changes'
                              ? `${filesChangedLabel(item.review.diffSummary.filesChanged)}, +${item.review.diffSummary.additions} added, -${item.review.diffSummary.deletions} deleted`
                              : filesHereNowLabel(item.changeSet.changedPaths.length)}
                          </p>
                        )}
                        {/* For the files here now the summary that Core wrote, above, already says why. */}
                        {view === 'files-here-now' ? null : (
                          <ComparisonNote
                            comparison={comparison}
                            onRetry={onRetryReview}
                            className="text-sm text-fg"
                          />
                        )}
                        {item.patchPayload?.text ? (
                          <details>
                            <summary className="cursor-pointer text-sm text-fg">
                              View {PATCH_WORDS[view].patch}
                            </summary>
                            <InlineOutput
                              byteLength={
                                workspaceSyncReviewPatchBytes(item.patchPayload).byteLength
                              }
                              // NanoCore publishes each whole review artifact once as immutable version 1.
                              href={client.artifactFiles.browserDownloadUrl({
                                workspaceId: item.review.workspaceId,
                                artifactId: item.artifactId,
                                artifactVersion: 1,
                              })}
                            >
                              {view === 'files-here-now' ? (
                                <FilesHereNow
                                  patch={new TextDecoder().decode(
                                    workspaceSyncReviewPatchBytes(item.patchPayload)
                                  )}
                                />
                              ) : (
                                <pre className="mt-2 whitespace-pre-wrap font-mono text-xs text-fg-muted">
                                  {new TextDecoder().decode(
                                    workspaceSyncReviewPatchBytes(item.patchPayload)
                                  )}
                                </pre>
                              )}
                            </InlineOutput>
                          </details>
                        ) : (
                          <p className="text-sm text-fg">{PATCH_WORDS[view].none}</p>
                        )}
                        {inspectedArtifactId === item.artifactId ? (
                          <InspectedWorkspaceArtifact artifactId={item.artifactId} />
                        ) : null}
                        <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
                          {REVIEW_ACTIONS.map((action) => (
                            <Button
                              key={action.decision}
                              size="sm"
                              variant={action.decision === 'accepted' ? 'accent' : 'secondary'}
                              aria-label={`${action.label} ${item.review.id}`}
                              isDisabled={reviewBusy}
                              onPress={() => onReview(item.review.id, action.decision)}
                            >
                              {action.label}
                            </Button>
                          ))}
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={`Inspect ${item.artifactId}`}
                            onPress={() => setInspectedArtifactId(item.artifactId)}
                          >
                            Inspect
                          </Button>
                        </div>
                      </>
                    ) : null}
                    <details>
                      <summary className="cursor-pointer text-sm text-fg">
                        Technical details
                      </summary>
                      <div className="mt-2 flex flex-col gap-1">
                        <p className="text-xs text-fg-muted">{item.review.id}</p>
                        <p className="text-xs text-fg-muted">{item.changeSet.id}</p>
                        <p className="text-xs text-fg-muted">{item.artifactId}</p>
                        {item.review.validation
                          .filter((check) => check.status === 'passed')
                          .map((check) => (
                            <p
                              key={`${check.command}:${check.status}`}
                              className="text-xs text-fg-muted"
                            >
                              {check.command} {check.status}
                            </p>
                          ))}
                      </div>
                    </details>
                  </div>
                </ListRow>
              );
            })}
          </Card>
        )}
      </section>

      <details className="flex flex-col gap-3">
        <summary className="cursor-pointer text-sm font-bold text-fg-strong">Diagnostics</summary>
        <SummaryRegion
          label="Input snapshots"
          emptyTitle="No input snapshots"
          emptyHint="Workspace input snapshots used for worker materialization will appear here."
        >
          {data.snapshots.map((snapshot) => (
            <ListRow key={snapshot.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">{snapshot.strategy}</p>
              <Badge>{snapshot.backend.kind}</Badge>
            </ListRow>
          ))}
        </SummaryRegion>

        <SummaryRegion
          label="Materializations"
          emptyTitle="No materializations"
          emptyHint="Materialization records for this Workspace will appear here."
        >
          {data.materializations.map((record) => (
            <ListRow key={record.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">{record.strategy}</p>
              <Badge>{record.backendKind}</Badge>
            </ListRow>
          ))}
        </SummaryRegion>

        <SummaryRegion
          label="Backend handles"
          emptyTitle="No backend handles"
          emptyHint="Redacted backend workspace handles will appear here."
        >
          {data.handles.map((handle) => (
            <ListRow key={handle.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">{handle.backendKind}</p>
              <StatusLight tone={statusTone(handle.cleanupStatus)}>
                {workspaceSyncStatusLabel(handle.cleanupStatus)}
              </StatusLight>
            </ListRow>
          ))}
        </SummaryRegion>

        <SummaryRegion
          label="Worker outputs"
          emptyTitle="No worker outputs"
          emptyHint="Collected worker output manifests will appear here."
        >
          {data.manifests.map((manifest) => (
            <ListRow key={manifest.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">
                {changedPathSummary(manifest.changedPaths)}
              </p>
              <StatusLight tone="neutral">{manifest.strategy}</StatusLight>
            </ListRow>
          ))}
        </SummaryRegion>

        <SummaryRegion
          label="Change sets"
          emptyTitle="No change sets"
          emptyHint="Collected workspace change sets will appear here."
        >
          {data.changeSets.map((changeSet) => (
            <ListRow key={changeSet.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">
                {changedPathSummary(changeSet.changedPaths)}
              </p>
              <StatusLight tone="neutral">{changeSet.strategy}</StatusLight>
            </ListRow>
          ))}
        </SummaryRegion>

        <SummaryRegion
          label="Staged reviews"
          emptyTitle="No staged reviews"
          emptyHint="Durable staged review rows will appear here."
        >
          {data.staged.map((review) => (
            <ListRow key={review.id}>
              <p className="min-w-0 flex-1 text-sm text-fg">{review.id}</p>
              <StatusLight tone={statusTone(review.status)}>
                {workspaceSyncStatusLabel(review.status)}
              </StatusLight>
            </ListRow>
          ))}
        </SummaryRegion>
      </details>

      <SummaryRegion
        label="Apply plans"
        emptyTitle="No apply plans"
        emptyHint="Review-gated apply plans will appear here."
      >
        {data.plans.map((plan) => (
          <ListRow key={plan.id}>
            <p className="min-w-0 flex-1 text-sm text-fg">{plan.plannedWrites.join(', ')}</p>
            <StatusLight tone={statusTone(plan.approvalState)}>
              {workspaceSyncStatusLabel(plan.approvalState)}
            </StatusLight>
          </ListRow>
        ))}
      </SummaryRegion>

      <SummaryRegion
        label="Apply results"
        emptyTitle="No apply results"
        emptyHint="Authoritative apply results will appear here."
      >
        {data.results.map((result) => (
          <ListRow key={result.id}>
            <p className="min-w-0 flex-1 text-sm text-fg">{result.appliedPaths.join(', ')}</p>
            <StatusLight tone={statusTone(result.status)}>
              {workspaceSyncStatusLabel(result.status)}
            </StatusLight>
          </ListRow>
        ))}
      </SummaryRegion>

      <section className="flex flex-col gap-3" aria-label="Recovery">
        <Eyebrow>Recovery</Eyebrow>
        {recoveryError ? <InlineAlert message={recoveryError} onRetry={onRetryRecovery} /> : null}
        {data.recovery.length === 0 ? (
          <EmptyState
            icon="alert"
            title="No recovery records"
            hint="Restart and backend-recovery records will appear here."
          />
        ) : (
          <Card className="py-0">
            {data.recovery.map((record) => (
              <div
                key={record.id}
                id={`recovery-${record.id}`}
                ref={record.id === recoveryId ? recoveryFocus : undefined}
                data-recovery-target={record.id === recoveryId ? '' : undefined}
                tabIndex={record.id === recoveryId ? -1 : undefined}
              >
                <ListRow className="w-full min-w-0 items-start">
                  <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 text-sm font-bold text-fg-strong">{record.id}</p>
                      <StatusLight tone={statusTone(record.stateAfter)}>
                        {workspaceSyncStatusLabel(record.stateAfter)}
                      </StatusLight>
                    </div>
                    <p className="text-xs text-fg-muted">{record.backendReachability.status}</p>
                    {record.collectedOutputManifestIds.map((manifestId) => (
                      <p key={manifestId} className="text-xs text-fg-muted">
                        {manifestId}
                      </p>
                    ))}
                    {record.evidenceBundleIds.map((bundleId) => (
                      <p key={bundleId} className="text-xs text-fg-muted">
                        {bundleId}
                      </p>
                    ))}
                    {record.affectedRecordIds.map((affectedId) => (
                      <p key={affectedId} className="text-xs text-fg-muted">
                        {affectedId}
                      </p>
                    ))}
                    {record.requiredHumanDecision ? (
                      <p className="text-sm text-fg">
                        {recoveryDecisionText(record.requiredHumanDecision)}
                      </p>
                    ) : null}
                    {record.retentionDecision ? (
                      <p className="text-xs text-fg-muted">{record.retentionDecision}</p>
                    ) : null}
                    {record.stateAfter === 'requires-human' ? (
                      <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
                        {RECOVERY_ACTIONS.map((action) => {
                          const preview = recoveryDecisionEffects(action.outcome, record);
                          if (action.decision !== 'abandon') {
                            return (
                              <div
                                key={action.decision}
                                className="flex max-w-64 flex-col gap-1 rounded-ok border border-separator p-2"
                              >
                                <Button
                                  size="sm"
                                  variant={
                                    action.decision === 'resume_collection' ? 'accent' : 'secondary'
                                  }
                                  aria-label={`${action.label} ${record.id}`}
                                  aria-description={preview}
                                  isDisabled={recoveryBusy}
                                  onPress={() => onRecovery(record.id, action.decision)}
                                >
                                  {action.label}
                                </Button>
                                <p className="text-xs text-fg-muted">{preview}</p>
                              </div>
                            );
                          }
                          return (
                            <Modal
                              key={action.decision}
                              trigger={
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  aria-label={`${action.label} ${record.id}`}
                                  aria-description={preview}
                                  isDisabled={recoveryBusy}
                                >
                                  {action.label}
                                  <span className="sr-only">{preview}</span>
                                </Button>
                              }
                            >
                              <Dialog title="Abandon recovery">
                                <p>
                                  This recovery becomes unrecoverable. Teardown-backend proceeds and
                                  retained evidence stays associated with this record.
                                </p>
                                <DialogFooter>
                                  <Button slot="close" variant="secondary">
                                    Cancel
                                  </Button>
                                  <Button
                                    slot="close"
                                    variant="negative"
                                    isDisabled={recoveryBusy}
                                    onPress={() => onRecovery(record.id, action.decision)}
                                  >
                                    Abandon
                                  </Button>
                                </DialogFooter>
                              </Dialog>
                            </Modal>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                </ListRow>
              </div>
            ))}
          </Card>
        )}
      </section>

      <SummaryRegion
        label="Quarantine"
        emptyTitle="No quarantine records"
        emptyHint="Quarantined workspace-sync output will appear here."
      >
        {data.quarantine.map((record) => (
          <ListRow key={record.id}>
            <p className="min-w-0 flex-1 text-sm text-fg">
              {workspaceSyncStatusLabel(record.failureKind)}
            </p>
            <StatusLight tone={statusTone(record.resolution)}>
              {workspaceSyncStatusLabel(record.resolution)}
            </StatusLight>
          </ListRow>
        ))}
      </SummaryRegion>
    </>
  );
}

/**
 * Renders one read-only Workspace Sync collection as product summaries.
 *
 * @param props Region label, empty copy, and summary rows.
 */
function SummaryRegion({
  label,
  emptyTitle,
  emptyHint,
  children,
}: {
  label: string;
  emptyTitle: string;
  emptyHint: string;
  children: ReactNode;
}) {
  const rows = Array.isArray(children) ? children : [children];
  const hasRows = rows.filter(Boolean).length > 0;
  return (
    <section className="flex flex-col gap-3" aria-label={label}>
      <Eyebrow>{label}</Eyebrow>
      {hasRows ? (
        <Card className="py-0">{children}</Card>
      ) : (
        <EmptyState icon="file" title={emptyTitle} hint={emptyHint} />
      )}
    </section>
  );
}

/** Renders the Workspace changes header and stale-state evidence. */
function WorkspaceChangesHeader({ stale = false }: { stale?: boolean }) {
  return (
    <PageHeader
      eyebrow="Workspace"
      title="Workspace changes"
      subtitle="Review staged worker changes, apply outcomes, and recovery decisions for the selected Workspace."
      actions={stale ? <StatusLight tone="notice">Status may be stale</StatusLight> : null}
    />
  );
}

type ChangedPath = WorkspaceSyncProjection['reviews'][number]['changeSet']['changedPaths'][number];
type RecoveryRecord = WorkspaceSyncProjection['recovery'][number];

/**
 * Renders one pending-review changed path with row-scoped status and effect fields.
 *
 * @param props One change-set path from the authoritative pending review.
 */
function ChangedPathPreview({ path, compared }: { path: ChangedPath; compared: boolean }) {
  return (
    <div className="mt-2 flex flex-col gap-1">
      <p className="text-sm text-fg">{path.path}</p>
      {compared && path.oldPath ? <p className="text-xs text-fg-muted">{path.oldPath}</p> : null}
      {compared ? (
        <StatusLight tone="neutral">{workspaceSyncStatusLabel(path.status)}</StatusLight>
      ) : null}
      {path.binaryReview ? (
        <>
          <p className="text-xs text-fg">{path.binaryReview.summary}</p>
          <p className="text-xs text-fg-muted">
            {workspaceSyncStatusLabel(path.binaryReview.mode)}
          </p>
          <p className="text-xs text-fg-muted">
            {workspaceSyncStatusLabel(path.binaryReview.reason)}
          </p>
        </>
      ) : null}
      {compared && path.oldPermissions ? (
        <p className="text-xs text-fg-muted">{path.oldPermissions}</p>
      ) : null}
      {compared && path.newPermissions ? (
        <p className="text-xs text-fg-muted">{path.newPermissions}</p>
      ) : null}
    </div>
  );
}

/**
 * Reads and renders one Artifact's exact title and content after Inspect.
 *
 * @param props Artifact id from the pending review row.
 */
function InspectedWorkspaceArtifact({ artifactId }: { artifactId: string }) {
  const client = useCoreClient();
  const workspaceId = useCurrentWorkspaceId();
  const artifact = useArtifact(workspaceId, artifactId);
  if (artifact.isLoading && artifact.data === undefined) {
    return <Skeleton lines={4} />;
  }
  if (artifact.isError || !artifact.data) {
    return (
      <InlineAlert message="Couldn't load that artifact." onRetry={() => void artifact.refetch()} />
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-2">
      <p className="text-sm font-bold text-fg-strong">{artifact.data.title}</p>
      {artifact.data.content.format === 'file' ? (
        <p className="text-sm text-fg-muted">
          {artifact.data.content.mediaType} · {artifact.data.content.byteLength.toLocaleString()}{' '}
          bytes · {artifact.data.contentDigest}. Inspect this exact version in Artifacts to download
          its original bytes.
        </p>
      ) : (
        <InlineOutput
          byteLength={utf8ByteLength(artifact.data.content.body)}
          href={client.artifactFiles.browserDownloadUrl({
            workspaceId: artifact.data.workspaceId,
            artifactId: artifact.data.id,
            artifactVersion: artifact.data.version,
          })}
        >
          <pre className="whitespace-pre-wrap text-sm text-fg">{artifact.data.content.body}</pre>
        </InlineOutput>
      )}
    </div>
  );
}

/**
 * Builds action-scoped recovery outcome, teardown, and retained-evidence copy.
 *
 * @param outcome Terminal state label for this decision.
 * @param record Authoritative reconciliation record that owns the evidence ids.
 * @returns Isolated preview text associated with one recovery control.
 */
function recoveryDecisionEffects(outcome: string, record: RecoveryRecord): string {
  return `${outcome}. Teardown-backend. Retains evidence ${record.evidenceBundleIds.join(' ')} ${record.collectedOutputManifestIds.join(' ')}`;
}

/**
 * Joins product-safe changed paths for a summary row.
 *
 * @param paths Changed-path records from a manifest or change set.
 * @returns Comma-separated relative paths.
 */
function changedPathSummary(paths: ReadonlyArray<{ path: string }>): string {
  return paths.map((entry) => entry.path).join(', ');
}

/**
 * Maps a durable status token to the Design status chip tone.
 *
 * @param value Server-owned status or kind token.
 * @returns Semantic chip tone.
 */
function statusTone(value: string): StatusTone {
  switch (value) {
    case 'accepted':
    case 'applied':
    case 'approved':
    case 'recovered':
    case 'released_to_review':
      return 'positive';
    case 'pending':
    case 'needs_refinement':
    case 'requires-human':
    case 'retained':
      return 'notice';
    case 'rejected':
    case 'blocked':
    case 'conflicted':
    case 'failed':
    case 'unrecoverable':
    case 'quarantined':
    case 'discarded':
      return 'negative';
    default:
      return 'neutral';
  }
}
