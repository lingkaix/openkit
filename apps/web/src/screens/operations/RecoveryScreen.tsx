import { QueryObserver, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useConnection } from '../../app/core-client';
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
  createRequestId,
  type FrozenWorkerRelease,
  isRecoveryRequired,
  operationsKeys,
  type RecoveryAdmissionRow,
  type RecoveryWorkerRow,
  type SchedulerAdmissionTarget,
  schedulerActionMessage,
  useCancelSchedulerAdmission,
  useCurrentWorkspaceId,
  useInterruptedWorkers,
  useRetryInterruptedWorker,
  useRetrySchedulerAdmission,
  useSchedulerAdmissions,
  useWorkspaces,
  workerActionMessage,
} from './data';

const ADMISSION_STATUS = {
  denied: { label: 'Denied', tone: 'negative' as const },
  queued: { label: 'Queued', tone: 'notice' as const },
};

/** Per-Workspace unsettled worker release: frozen command, safe copy, recovery phase, and lock. */
type WorkerOwner = {
  lock: { workspaceId: string; checkpointId: string };
  frozen: FrozenWorkerRelease;
  /** The exact mutation promise settled; this is not proof of its effect outcome. */
  settled: boolean;
  recoveryRequired: boolean;
  message: string | null;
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
  const retryWorker = useRetryInterruptedWorker();
  const retryAdmission = useRetrySchedulerAdmission();
  const cancelAdmission = useCancelSchedulerAdmission();
  const { failed: disconnected } = useConnection();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [workerLock, setWorkerLock] = useState<WorkerOwner['lock'] | null>(null);
  const [frozenWorker, setFrozenWorker] = useState<FrozenWorkerRelease | null>(null);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [workerMessage, setWorkerMessage] = useState<string | null>(null);
  const [schedulerLock, setSchedulerLock] = useState<SchedulerAdmissionTarget | null>(null);
  const [schedulerMessage, setSchedulerMessage] = useState<string | null>(null);
  const [workersSeen, setWorkersSeen] = useState(false);
  const [admissionsSeen, setAdmissionsSeen] = useState(false);
  const [workersVerified, setWorkersVerified] = useState(false);
  const [verifiedAdmissionWorkspaces, setVerifiedAdmissionWorkspaces] = useState<Set<string>>(
    () => new Set()
  );
  const workspaceIdRef = useRef(workspaceId);
  const workerOwnersRef = useRef(new Map<string, WorkerOwner>());
  const schedulerOwnersRef = useRef(new Map<string, SchedulerOwner>());
  workspaceIdRef.current = workspaceId;

  function showWorkerOwner(owner: WorkerOwner | undefined) {
    setWorkerLock(owner?.lock ?? null);
    setFrozenWorker(owner?.frozen ?? null);
    setRecoveryRequired(owner?.recoveryRequired ?? false);
    setWorkerMessage(owner?.message ?? null);
  }

  function showSchedulerOwner(owner: SchedulerOwner | undefined) {
    setSchedulerLock(owner?.target ?? null);
    setSchedulerMessage(owner?.message ?? null);
  }

  function writeWorkerOwner(originWorkspaceId: string, owner: WorkerOwner | null) {
    if (owner) workerOwnersRef.current.set(originWorkspaceId, owner);
    else workerOwnersRef.current.delete(originWorkspaceId);
    if (workspaceIdRef.current === originWorkspaceId) showWorkerOwner(owner ?? undefined);
  }

  function writeSchedulerOwner(originWorkspaceId: string, owner: SchedulerOwner | null) {
    if (owner) schedulerOwnersRef.current.set(originWorkspaceId, owner);
    else schedulerOwnersRef.current.delete(originWorkspaceId);
    if (workspaceIdRef.current === originWorkspaceId) showSchedulerOwner(owner ?? undefined);
  }

  // Display state follows the selected Workspace; complete unsettled owners stay keyed per Workspace.
  useEffect(() => {
    const workerOwner = workspaceId ? workerOwnersRef.current.get(workspaceId) : undefined;
    const schedulerOwner = workspaceId ? schedulerOwnersRef.current.get(workspaceId) : undefined;
    setInspectedId(null);
    setWorkerLock(workerOwner?.lock ?? null);
    setFrozenWorker(workerOwner?.frozen ?? null);
    setRecoveryRequired(workerOwner?.recoveryRequired ?? false);
    setWorkerMessage(workerOwner?.message ?? null);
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
    if (workersQuery.isFetchedAfterMount && workersSuccess && !workersQuery.isFetching) {
      setWorkersVerified(true);
    }
  }, [workersQuery.isFetchedAfterMount, workersQuery.isFetching, workersSuccess]);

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

  function matchesWorkerOrigin(originWorkspaceId: string, checkpointId: string) {
    return workerOwnersRef.current.get(originWorkspaceId)?.lock.checkpointId === checkpointId;
  }

  function matchesSchedulerOrigin(originWorkspaceId: string, queueEntryId: string) {
    return schedulerOwnersRef.current.get(originWorkspaceId)?.target.queueEntryId === queueEntryId;
  }

  async function refetchExact(queryKey: readonly unknown[]) {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (!query) return false;
    const updatesBeforeRead = query.state.dataUpdateCount;
    // Keep the command-owned read observed across Workspace changes; enabled:false starts no automatic read.
    const observer = new QueryObserver(queryClient, {
      ...query.options,
      queryKey: query.queryKey,
      enabled: false,
    });
    const release = observer.subscribe(() => {});
    try {
      // A read that started before the command result cannot prove that result. Cancel it even
      // when denial clearing removed prior data; TanStack otherwise reuses it as the same query.
      await query.cancel({ silent: true });
      await observer.refetch();
      // Cancellation can restore cached success; only this retained query's completed new read settles.
      return (
        queryClient.getQueryCache().find({ queryKey, exact: true }) === query &&
        query.state.status === 'success' &&
        query.state.fetchStatus === 'idle' &&
        query.state.dataUpdateCount > updatesBeforeRead
      );
    } finally {
      release();
    }
  }

  async function settleWorkerRead(originWorkspaceId: string, checkpointId: string) {
    if (!matchesWorkerOrigin(originWorkspaceId, checkpointId)) return;
    // A pre-result refresh must not settle a promise that completes during that read.
    const ownerAtStart = workerOwnersRef.current.get(originWorkspaceId);
    const eligibleOwner = ownerAtStart?.settled ? ownerAtStart : null;
    try {
      const ok = await refetchExact(operationsKeys.workers(originWorkspaceId));
      if (!matchesWorkerOrigin(originWorkspaceId, checkpointId)) return;
      if (!ok || !eligibleOwner || workerOwnersRef.current.get(originWorkspaceId) !== eligibleOwner)
        return;
      // A read cannot settle an unknown command result or replace its exact retry identity.
      if (workerOwnersRef.current.get(originWorkspaceId)?.message) return;
      writeWorkerOwner(originWorkspaceId, null);
    } catch {
      // Keep the originating owner and stale rows until an authoritative read succeeds.
    }
  }

  async function settleAdmissionRead(originWorkspaceId: string, queueEntryId: string) {
    if (!matchesSchedulerOrigin(originWorkspaceId, queueEntryId)) return;
    // A pre-result refresh must not settle a promise that completes during that read.
    const ownerAtStart = schedulerOwnersRef.current.get(originWorkspaceId);
    const eligibleOwner = ownerAtStart?.settled ? ownerAtStart : null;
    try {
      const ok = await refetchExact(operationsKeys.admissions(originWorkspaceId));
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

  const workersReadAvailable =
    workersVerified && workersSuccess && workersQuery.fetchStatus === 'idle';

  function workerReleaseLocked() {
    if (disconnected || !workersReadAvailable) return true;
    if (!workspaceId) return false;
    const lock =
      (workerLock?.workspaceId === workspaceId ? workerLock : null) ??
      workerOwnersRef.current.get(workspaceId)?.lock ??
      null;
    return Boolean(lock);
  }

  const schedulerActionsBlocked =
    disconnected ||
    !workspaceId ||
    !verifiedAdmissionWorkspaces.has(workspaceId) ||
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

  function retryInterrupted(row: RecoveryWorkerRow, command?: FrozenWorkerRelease) {
    if (disconnected || !workersReadAvailable) return;
    if (workerReleaseLocked() && !command) return;
    if (row.workspaceId !== workspaceId || !row.canRetry) return;
    const next =
      command ??
      (frozenWorker?.checkpointId === row.checkpointId &&
      frozenWorker.workspaceId === row.workspaceId
        ? frozenWorker
        : {
            workspaceId: row.workspaceId,
            threadId: row.threadId,
            turnId: row.turnId,
            requestId: createRequestId(),
            checkpointId: row.checkpointId,
          });
    if (next.checkpointId !== row.checkpointId || next.workspaceId !== row.workspaceId) return;
    writeWorkerOwner(row.workspaceId, {
      lock: { workspaceId: row.workspaceId, checkpointId: row.checkpointId },
      frozen: next,
      settled: false,
      recoveryRequired: false,
      message: null,
    });
    const originWorkspaceId = next.workspaceId;
    const originCheckpointId = next.checkpointId;
    void retryWorker.mutateAsync(next).then(
      () => {
        if (!matchesWorkerOrigin(originWorkspaceId, originCheckpointId)) return;
        const owner = workerOwnersRef.current.get(originWorkspaceId);
        if (!owner) return;
        writeWorkerOwner(originWorkspaceId, { ...owner, settled: true });
        void settleWorkerRead(originWorkspaceId, originCheckpointId);
      },
      (error) => {
        if (!matchesWorkerOrigin(originWorkspaceId, originCheckpointId)) return;
        const owner = workerOwnersRef.current.get(originWorkspaceId);
        if (!owner) return;
        if (isRecoveryRequired(error)) {
          writeWorkerOwner(originWorkspaceId, {
            ...owner,
            settled: true,
            recoveryRequired: true,
            message: null,
          });
          void settleWorkerRead(originWorkspaceId, originCheckpointId);
          return;
        }
        writeWorkerOwner(originWorkspaceId, {
          ...owner,
          settled: true,
          recoveryRequired: false,
          message: workerActionMessage(error),
        });
      }
    );
  }

  function retryAdmissionRow(row: RecoveryAdmissionRow) {
    if (
      schedulerActionsBlocked ||
      admissionsLoading ||
      row.workspaceId !== workspaceId ||
      row.status !== 'denied'
    ) {
      return;
    }
    writeSchedulerOwner(row.workspaceId, {
      target: { workspaceId: row.workspaceId, queueEntryId: row.queueEntryId },
      status: row.status,
      settled: false,
      message: null,
    });
    const originWorkspaceId = row.workspaceId;
    const originQueueEntryId = row.queueEntryId;
    void retryAdmission
      .mutateAsync({ workspaceId: row.workspaceId, queueEntryId: row.queueEntryId })
      .then(
        () => {
          if (!matchesSchedulerOrigin(originWorkspaceId, originQueueEntryId)) return;
          const owner = schedulerOwnersRef.current.get(originWorkspaceId);
          if (!owner) return;
          writeSchedulerOwner(originWorkspaceId, { ...owner, settled: true });
          void settleAdmissionRead(originWorkspaceId, originQueueEntryId);
        },
        (error) => {
          if (!matchesSchedulerOrigin(originWorkspaceId, originQueueEntryId)) return;
          const owner = schedulerOwnersRef.current.get(originWorkspaceId);
          if (!owner) return;
          writeSchedulerOwner(originWorkspaceId, {
            ...owner,
            settled: true,
            message: schedulerActionMessage(error, 'retry'),
          });
        }
      );
  }

  function cancelAdmissionRow(row: RecoveryAdmissionRow) {
    if (schedulerActionsBlocked || admissionsLoading || row.workspaceId !== workspaceId) return;
    writeSchedulerOwner(row.workspaceId, {
      target: { workspaceId: row.workspaceId, queueEntryId: row.queueEntryId },
      status: row.status,
      settled: false,
      message: null,
    });
    const originWorkspaceId = row.workspaceId;
    const originQueueEntryId = row.queueEntryId;
    void cancelAdmission
      .mutateAsync({ workspaceId: row.workspaceId, queueEntryId: row.queueEntryId })
      .then(
        () => {
          if (!matchesSchedulerOrigin(originWorkspaceId, originQueueEntryId)) return;
          const owner = schedulerOwnersRef.current.get(originWorkspaceId);
          if (!owner) return;
          writeSchedulerOwner(originWorkspaceId, { ...owner, settled: true });
          void settleAdmissionRead(originWorkspaceId, originQueueEntryId);
        },
        (error) => {
          if (!matchesSchedulerOrigin(originWorkspaceId, originQueueEntryId)) return;
          const owner = schedulerOwnersRef.current.get(originWorkspaceId);
          if (!owner) return;
          writeSchedulerOwner(originWorkspaceId, {
            ...owner,
            settled: true,
            message: schedulerActionMessage(error, 'cancel'),
          });
        }
      );
  }

  function retryWorkerSettlement() {
    const origin = workspaceId ? workerOwnersRef.current.get(workspaceId) : undefined;
    if (origin && matchesWorkerOrigin(origin.lock.workspaceId, origin.lock.checkpointId)) {
      void settleWorkerRead(origin.lock.workspaceId, origin.lock.checkpointId);
      return;
    }
    void workersQuery.refetch();
  }

  function retryAdmissionSettlement() {
    const origin = workspaceId ? schedulerOwnersRef.current.get(workspaceId) : undefined;
    if (origin && matchesSchedulerOrigin(origin.target.workspaceId, origin.target.queueEntryId)) {
      void settleAdmissionRead(origin.target.workspaceId, origin.target.queueEntryId);
      return;
    }
    void admissionsQuery.refetch();
  }

  const workerQueryErrorVisible = workersError && workspaceId !== null;

  const workersAlert = workerQueryErrorVisible
    ? {
        message: "Couldn't load interrupted workers.",
        onRetry: retryWorkerSettlement,
      }
    : recoveryRequired
      ? {
          message: 'Recovery required',
          onRetry: retryWorkerSettlement,
        }
      : workerMessage && frozenWorker
        ? {
            message: workerMessage,
            onRetry: workersReadAvailable
              ? () => {
                  const row = workers.find(
                    (item) => item.checkpointId === frozenWorker.checkpointId
                  );
                  if (row) retryInterrupted(row, frozenWorker);
                }
              : undefined,
          }
        : null;

  const schedulerAlert = admissionsError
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
          {workersAlert ? (
            <InlineAlert message={workersAlert.message} onRetry={workersAlert.onRetry} />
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
                        isDisabled={workerReleaseLocked()}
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
                        <Button
                          size="sm"
                          isDisabled={schedulerActionsBlocked}
                          onPress={() => retryAdmissionRow(row)}
                        >
                          Retry
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        isDisabled={schedulerActionsBlocked}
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
