import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { changeKey, held, missingItem, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Eyebrow,
  InlineAlert,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
} from '../../primitives';
import {
  cancelledWithoutListAccess,
  cancelScheduledWork,
  operationsKeys,
  type RecoveryAdmissionRow,
  type RecoveryWorkerRow,
  releaseCheckpoint,
  scheduledState,
  useCurrentWorkspaceId,
  useInterruptedWorkers,
  useSchedulerAdmissions,
  useWorkspaces,
} from './data';

const ADMISSION_STATUS = {
  denied: { label: 'Denied', tone: 'negative' as const },
  queued: { label: 'Queued', tone: 'notice' as const },
};

const INSPECT_FIELDS = [
  ['Checkpoint ID', (row: RecoveryWorkerRow) => row.checkpointId],
  ['Turn ID', (row: RecoveryWorkerRow) => row.turnId],
  ['Stage', (row: RecoveryWorkerRow) => row.stage],
  ['Context digest', (row: RecoveryWorkerRow) => row.contextDigest],
  ['Stop reason', (row: RecoveryWorkerRow) => row.stopReason],
] as const;

/** Stable DOM id for one worker inspect panel. */
function inspectPanelId(checkpointId: string) {
  return `worker-inspect-${checkpointId}`;
}

/** Live Recovery surface whose current reads admit effects without replacing unsettled command owners. */
export function RecoveryScreen() {
  const queryClient = useQueryClient();
  const workspaces = useWorkspaces();
  const workspaceId = useCurrentWorkspaceId();
  const workersQuery = useInterruptedWorkers(workspaceId);
  const admissionsQuery = useSchedulerAdmissions(workspaceId);
  const workersSuccess = workersQuery.kind === 'observed' && !workersQuery.retained;
  const workersError =
    workersQuery.kind === 'failed' ||
    workersQuery.kind === 'denied' ||
    (workersQuery.kind === 'observed' && workersQuery.retained);
  const admissionsSuccess = admissionsQuery.kind === 'observed' && !admissionsQuery.retained;
  const admissionsError =
    admissionsQuery.kind === 'failed' ||
    admissionsQuery.kind === 'denied' ||
    (admissionsQuery.kind === 'observed' && admissionsQuery.retained);
  const changes = useSentChanges(useCoreClient());
  const releases = changes.read().filter((s) => s.home === changeKey('checkpoint', workspaceId));
  const schedulerHome = changeKey('scheduler', workspaceId);
  const schedulerChanges = changes.read().filter((state) => state.home === schedulerHome);
  const workerRetry = releases.some((state) => state.awaitingRead && state.checkFailed);
  const admissionRetry = schedulerChanges.some((state) => state.awaitingRead && state.checkFailed);
  const { failed: disconnected } = useConnection();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [workersSeen, setWorkersSeen] = useState(false);
  const [admissionsSeen, setAdmissionsSeen] = useState(false);
  const [verifiedAdmissionWorkspaces, setVerifiedAdmissionWorkspaces] = useState<Set<string>>(
    () => new Set()
  );
  useEffect(() => {
    if (workspaceId) setInspectedId(null);
  }, [workspaceId]);

  useEffect(() => {
    if (!workspaces.isSuccess) return;
    if (!workspaceId || workersSuccess || workersError) {
      setWorkersSeen(true);
    }
  }, [workspaces.isSuccess, workersError, workersSuccess, workspaceId]);

  useEffect(() => {
    if (!workspaces.isSuccess) return;
    if (!workspaceId || admissionsSuccess || admissionsError) {
      setAdmissionsSeen(true);
    }
  }, [admissionsError, admissionsSuccess, workspaceId, workspaces.isSuccess]);

  useEffect(() => {
    if (
      workspaceId &&
      admissionsQuery.isFetchedAfterMount &&
      admissionsSuccess &&
      !admissionsQuery.isFetching
    ) {
      setVerifiedAdmissionWorkspaces((current) => {
        if (current.has(workspaceId)) return current;
        const next = new Set(current);
        next.add(workspaceId);
        return next;
      });
    }
  }, [
    admissionsQuery.isFetchedAfterMount,
    admissionsQuery.isFetching,
    admissionsSuccess,
    workspaceId,
  ]);

  const workers = workersQuery.kind === 'observed' ? workersQuery.data : [];
  const admissions = admissionsQuery.kind === 'observed' ? admissionsQuery.data : [];
  const workersLoading = Boolean(workspaceId) && workersQuery.kind !== 'observed' && !workersError;
  const admissionsLoading =
    Boolean(workspaceId) && admissionsQuery.kind !== 'observed' && !admissionsError;

  const staleWorkers =
    workspaceId && queryClient.getQueryState(operationsKeys.workers(workspaceId))?.isInvalidated;
  const workersReadAvailable =
    !staleWorkers &&
    workersQuery.isFetchedAfterMount &&
    workersSuccess &&
    workersQuery.fetchStatus === 'idle';

  const schedulerActionsBlocked =
    schedulerChanges.some((change) => change.phase === 'sending') ||
    disconnected ||
    !workspaceId ||
    !verifiedAdmissionWorkspaces.has(workspaceId) ||
    queryClient.getQueryState(operationsKeys.admissions(workspaceId))?.isInvalidated ||
    !admissionsSuccess ||
    admissionsQuery.fetchStatus !== 'idle';

  if (!workspaces.isSuccess) {
    return (
      <Page>
        {workspaces.isError ? (
          <>
            <PageHeader title="Recovery" />
            <InlineAlert
              message="Couldn't load workspaces."
              onRetry={() => void workspaces.refetch()}
            />
          </>
        ) : (
          <Skeleton lines={8} />
        )}
      </Page>
    );
  }

  function release(row: RecoveryWorkerRow) {
    const { workspaceId, checkpointId, threadId, turnId } = row;
    return changes.forms.bind(
      releaseCheckpoint,
      { workspaceId, checkpointId, threadId, turnId },
      { revision: null, values: {} },
      queryClient
    );
  }
  function retryInterrupted(row: RecoveryWorkerRow) {
    if (disconnected || !workersReadAvailable || !row.canRetry || row.workspaceId !== workspaceId)
      return;
    void release(row).send?.();
  }

  function cancellation({ workspaceId, queueEntryId, status }: RecoveryAdmissionRow) {
    return changes.forms.bind(
      cancelScheduledWork,
      { workspaceId, queueEntryId, status },
      { revision: null, values: {} },
      queryClient
    );
  }
  function cancelAdmissionRow(row: RecoveryAdmissionRow) {
    if (schedulerActionsBlocked || admissionsLoading || row.workspaceId !== workspaceId) return;
    void cancellation(row).send?.();
  }

  return (
    <Page>
      <PageHeader title="Recovery" />

      {workersSeen ? (
        <section className="flex flex-col gap-3" aria-label="Interrupted workers">
          <div className="flex flex-wrap items-center gap-2">
            <Eyebrow>Interrupted workers</Eyebrow>
            {workersQuery.kind === 'observed' ? (
              <ObservedState
                observedAt={workersQuery.observedAt}
                retained={workersQuery.retained}
                staleAfterMs={60_000}
              />
            ) : null}
          </div>
          {workersError &&
          !workerRetry &&
          (workersQuery.kind === 'denied' || !releases.some(held)) ? (
            <InlineAlert
              message="Couldn't load interrupted workers."
              onRetry={() => void workersQuery.refetch()}
            />
          ) : (
            releases.map((state) => (
              <ChangeStatus
                key={state.id}
                state={state}
                changes={changes}
                deniedReadError={
                  'The checkpoint was released. Check your access to interrupted workers.'
                }
                readError={"Couldn't load interrupted workers."}
                current={
                  workersError && !state.checkFailed
                    ? "Couldn't load interrupted workers."
                    : state.looked &&
                      workersSuccess &&
                      (workers.some((w) => w.checkpointId === state.reference)
                        ? 'The checkpoint is still listed.'
                        : missingItem)
                }
              />
            ))
          )}
          {!workersError && !workerRetry && staleWorkers && !workersQuery.isFetching ? (
            <InlineAlert
              message="Refresh the list before releasing another checkpoint."
              onRetry={() => void workersQuery.refetch()}
            />
          ) : null}
          {!workersError &&
          workersQuery.fetchStatus === 'idle' &&
          !workersLoading &&
          workers.length === 0 ? (
            <p className="text-sm text-fg-muted">No interrupted workers</p>
          ) : null}
          {workers.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {workers.map((row) => (
                <li
                  key={row.checkpointId}
                  className="ok-card flex flex-col gap-2 rounded-ok-lg border border-separator bg-card p-3"
                >
                  <p className="text-sm font-bold text-fg-strong">
                    {row.diagnosticsSummary || row.checkpointId}
                  </p>
                  {row.canInspect ? (
                    <div
                      id={inspectPanelId(row.checkpointId)}
                      hidden={inspectedId !== row.checkpointId}
                      className="flex flex-col gap-1 text-xs text-fg-muted"
                    >
                      {inspectedId === row.checkpointId ? (
                        <>
                          {INSPECT_FIELDS.map(([label, readValue]) => (
                            <p key={label} className="flex flex-col gap-0.5">
                              <span>{label}</span>
                              <span>{readValue(row)}</span>
                            </p>
                          ))}
                          {row.choices.map((choice) => (
                            <p key={`${choice.kind}:${choice.label}`}>{choice.label}</p>
                          ))}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    {row.canInspect ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        aria-expanded={inspectedId === row.checkpointId}
                        aria-controls={inspectPanelId(row.checkpointId)}
                        onPress={() =>
                          setInspectedId((current) =>
                            current === row.checkpointId ? null : row.checkpointId
                          )
                        }
                      >
                        Inspect
                      </Button>
                    ) : null}
                    {row.canRetry ? (
                      <Button
                        size="sm"
                        isDisabled={disconnected || !workersReadAvailable || !release(row).send}
                        onPress={() => retryInterrupted(row)}
                      >
                        Release checkpoint
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : (
        <Skeleton lines={3} />
      )}

      {admissionsSeen ? (
        <section className="flex flex-col gap-3" aria-label="Scheduler admissions">
          <div className="flex flex-wrap items-center gap-2">
            <Eyebrow>Scheduler admissions</Eyebrow>
            {admissionsQuery.kind === 'observed' ? (
              <ObservedState
                observedAt={admissionsQuery.observedAt}
                retained={admissionsQuery.retained}
                staleAfterMs={60_000}
              />
            ) : null}
          </div>
          {admissionsError && !admissionRetry ? (
            <InlineAlert
              message="Couldn't load scheduler admissions."
              onRetry={() => void admissionsQuery.refetch()}
            />
          ) : null}
          {schedulerChanges
            .filter(
              (state) =>
                state.phase === 'refused' &&
                !admissionsError &&
                admissions.some(
                  (row) => row.queueEntryId === state.reference && row.status === state.context
                )
            )
            .map((state) => (
              <InlineAlert
                key={state.id}
                message={state.reason ?? "Couldn't cancel the scheduled work."}
                onRetry={() => void changes.readAgain(state)}
              />
            ))}
          {schedulerChanges
            .filter((state) => held(state) || state.phase === 'confirmed')
            .map((state) => {
              const row = admissions.find((item) => item.queueEntryId === state.reference);
              return (
                <ChangeStatus
                  key={state.id}
                  state={state}
                  changes={changes}
                  deniedReadError={cancelledWithoutListAccess}
                  readError={"Couldn't load scheduler admissions."}
                  current={
                    state.looked &&
                    admissionsSuccess &&
                    (row ? scheduledState(row.status) : missingItem)
                  }
                />
              );
            })}
          {admissionsLoading ? <Skeleton lines={2} /> : null}
          {!admissionsError &&
          admissionsQuery.fetchStatus === 'idle' &&
          !admissionsLoading &&
          admissions.length === 0 ? (
            <p className="text-sm text-fg-muted">No scheduler admissions</p>
          ) : null}
          {!admissionsLoading && admissions.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {admissions.map((row) => {
                const status = ADMISSION_STATUS[row.status];
                return (
                  <li
                    key={row.queueEntryId}
                    className="ok-card flex flex-col gap-2 rounded-ok-lg border border-separator bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusLight tone={status.tone}>{status.label}</StatusLight>
                      <p className="text-sm font-bold text-fg-strong">{row.requestedAgentId}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {row.status === 'denied' ? (
                        <p className="text-sm text-fg-muted">
                          {row.denialReason ? `Denied: ${row.denialReason}. ` : null}
                          This entry will never run. Cancel it, then send the work again.
                        </p>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        isDisabled={schedulerActionsBlocked || !cancellation(row).send}
                        onPress={() => cancelAdmissionRow(row)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ) : null}
    </Page>
  );
}
