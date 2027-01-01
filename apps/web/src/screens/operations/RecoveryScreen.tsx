import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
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
  refetchExact,
  releaseCheckpoint,
  type SchedulerAdmissionTarget,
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

/** Per-Workspace unsettled scheduler mutation: exact target, row status, and safe message. */
type SchedulerOwner = {
  target: SchedulerAdmissionTarget;
  status: RecoveryAdmissionRow['status'];
  /** The exact mutation promise settled; this is not proof of its effect outcome. */
  settled: boolean;
  message: string | null;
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
  const workerRetry = releases.some((state) => changes.forms.retryRead(state));
  const admissionRetry = schedulerChanges.some((state) => changes.forms.retryRead(state));
  const { failed: disconnected } = useConnection();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [schedulerLock, setSchedulerLock] = useState<SchedulerAdmissionTarget | null>(null);
  const [schedulerMessage, setSchedulerMessage] = useState<string | null>(null);
  const [workersSeen, setWorkersSeen] = useState(false);
  const [admissionsSeen, setAdmissionsSeen] = useState(false);
  const [verifiedAdmissionWorkspaces, setVerifiedAdmissionWorkspaces] = useState<Set<string>>(
    () => new Set()
  );
  const workspaceIdRef = useRef(workspaceId);
  const schedulerOwnersRef = useRef(new Map<string, SchedulerOwner>());
  workspaceIdRef.current = workspaceId;

  function showSchedulerOwner(owner: SchedulerOwner | undefined) {
    setSchedulerLock(owner?.target ?? null);
    setSchedulerMessage(owner?.message ?? null);
  }

  function writeSchedulerOwner(originWorkspaceId: string, owner: SchedulerOwner | null) {
    if (owner) schedulerOwnersRef.current.set(originWorkspaceId, owner);
    else schedulerOwnersRef.current.delete(originWorkspaceId);
    if (workspaceIdRef.current === originWorkspaceId) showSchedulerOwner(owner ?? undefined);
  }

  // Display state follows the selected Workspace; complete unsettled owners stay keyed per Workspace.
  useEffect(() => {
    const schedulerOwner = workspaceId ? schedulerOwnersRef.current.get(workspaceId) : undefined;
    setInspectedId(null);
    setSchedulerLock(schedulerOwner?.target ?? null);
    setSchedulerMessage(schedulerOwner?.message ?? null);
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

  function matchesSchedulerOrigin(originWorkspaceId: string, queueEntryId: string) {
    return schedulerOwnersRef.current.get(originWorkspaceId)?.target.queueEntryId === queueEntryId;
  }

  async function settleAdmissionRead(originWorkspaceId: string, queueEntryId: string) {
    if (!matchesSchedulerOrigin(originWorkspaceId, queueEntryId)) return;
    // A pre-result refresh must not settle a promise that completes during that read.
    const ownerAtStart = schedulerOwnersRef.current.get(originWorkspaceId);
    const eligibleOwner = ownerAtStart?.settled ? ownerAtStart : null;
    try {
      const ok = await refetchExact(queryClient, operationsKeys.admissions(originWorkspaceId));
      if (!matchesSchedulerOrigin(originWorkspaceId, queueEntryId)) return;
      if (
        !ok ||
        !eligibleOwner ||
        schedulerOwnersRef.current.get(originWorkspaceId) !== eligibleOwner
      )
        return;
      const owner = schedulerOwnersRef.current.get(originWorkspaceId);
      const rows = queryClient.getQueryData<RecoveryAdmissionRow[]>(
        operationsKeys.admissions(originWorkspaceId)
      );
      if (
        owner?.message &&
        rows?.some((row) => row.queueEntryId === queueEntryId && row.status === owner.status)
      ) {
        return;
      }
      writeSchedulerOwner(originWorkspaceId, null);
    } catch {
      // Keep the originating owner and stale rows until an authoritative read succeeds.
    }
  }

  const staleWorkers =
    workspaceId && queryClient.getQueryState(operationsKeys.workers(workspaceId))?.isInvalidated;
  const workersReadAvailable =
    !staleWorkers &&
    workersQuery.isFetchedAfterMount &&
    workersSuccess &&
    workersQuery.fetchStatus === 'idle';

  const schedulerActionsBlocked =
    disconnected ||
    !workspaceId ||
    !verifiedAdmissionWorkspaces.has(workspaceId) ||
    queryClient.getQueryState(operationsKeys.admissions(workspaceId))?.isInvalidated ||
    !admissionsSuccess ||
    admissionsQuery.fetchStatus !== 'idle' ||
    Boolean(
      workspaceId &&
        ((schedulerLock?.workspaceId === workspaceId ? schedulerLock : null) ??
          schedulerOwnersRef.current.get(workspaceId)?.target ??
          null)
    );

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
    void release(row)
      .send?.()
      .then((state) => {
        if (state?.code === 'recovery_required')
          void refetchExact(queryClient, operationsKeys.workers(row.workspaceId)).catch(() => {});
      });
  }

  function cancellation({ workspaceId, queueEntryId }: RecoveryAdmissionRow) {
    return changes.forms.bind(
      cancelScheduledWork,
      { workspaceId, queueEntryId },
      { revision: null, values: {} },
      queryClient
    );
  }
  function cancelAdmissionRow(row: RecoveryAdmissionRow) {
    const { send } = cancellation(row);
    if (!send || schedulerActionsBlocked || admissionsLoading || row.workspaceId !== workspaceId)
      return;
    writeSchedulerOwner(row.workspaceId, {
      target: { workspaceId: row.workspaceId, queueEntryId: row.queueEntryId },
      status: row.status,
      settled: false,
      message: null,
    });
    const originWorkspaceId = row.workspaceId;
    const originQueueEntryId = row.queueEntryId;

    void send().then((state) => {
      if (!state) return;
      if (!matchesSchedulerOrigin(originWorkspaceId, originQueueEntryId)) return;
      if (state.phase !== 'refused') {
        writeSchedulerOwner(originWorkspaceId, null);
        return;
      }
      const owner = schedulerOwnersRef.current.get(originWorkspaceId);
      if (!owner) return;
      writeSchedulerOwner(originWorkspaceId, {
        ...owner,
        settled: true,
        message:
          state.reason ??
          (state.code === 'workspace_access_denied'
            ? 'Access denied.'
            : "Couldn't cancel the scheduled work."),
      });
    });
  }

  function retryAdmissionSettlement() {
    const origin = workspaceId ? schedulerOwnersRef.current.get(workspaceId) : undefined;
    if (origin && matchesSchedulerOrigin(origin.target.workspaceId, origin.target.queueEntryId)) {
      void settleAdmissionRead(origin.target.workspaceId, origin.target.queueEntryId);
      return;
    }
    void admissionsQuery.refetch();
  }

  const schedulerAlert =
    admissionsError && !admissionRetry
      ? {
          message: "Couldn't load scheduler admissions.",
          onRetry: retryAdmissionSettlement,
        }
      : schedulerMessage
        ? {
            message: schedulerMessage,
            onRetry: retryAdmissionSettlement,
          }
        : null;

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
                key={state.requestId}
                state={state}
                changes={changes}
                readError={
                  workersQuery.kind === 'denied'
                    ? 'The checkpoint was released. Check your access to interrupted workers.'
                    : "Couldn't load interrupted workers."
                }
                refresh={workersQuery.refetch}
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
          {schedulerAlert ? (
            <InlineAlert message={schedulerAlert.message} onRetry={schedulerAlert.onRetry} />
          ) : null}
          {schedulerChanges
            .filter((state) => held(state) || state.phase === 'confirmed')
            .map((state) => {
              const row = admissions.find((item) => item.queueEntryId === state.reference);
              return (
                <ChangeStatus
                  key={state.requestId}
                  state={state}
                  changes={changes}
                  readError={
                    admissionsQuery.kind === 'denied'
                      ? cancelledWithoutListAccess
                      : "Couldn't load scheduler admissions."
                  }
                  refresh={admissionsQuery.refetch}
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
