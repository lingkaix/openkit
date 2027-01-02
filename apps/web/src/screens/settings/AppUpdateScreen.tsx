import type {
  AppUpdateApprovalSummary,
  AppUpdateSource,
  AppUpdateStatusResponse,
  PrepareAppUpdateResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { held, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
  Switch,
  TextField,
  useObservedQuery,
} from '../../primitives';
import { useRecipient } from './setting-forms';

const deployment = {
  result: 'none' as const,
  identity: () => [],
  things: () => [['app-update']],
  home: () => 'app-update',
};
const emptySource = { tag: '', sourceCommit: '', appDigest: '', expectedCurrentImageId: '' };
const prepareUpdate = defineForm<null, typeof emptySource, null>()({
  ...deployment,
  id: 'app-update.prepare',
  operation: 'app-update.prepare',
  words: 'the update was prepared',
  labels: {
    tag: 'Release tag',
    sourceCommit: 'Source commit',
    appDigest: 'Image digest',
    expectedCurrentImageId: 'Expected current image',
  },
  input: (_, { tag, sourceCommit, appDigest, expectedCurrentImageId }) => ({
    expectedCurrentImageId: expectedCurrentImageId.trim(),
    source: { appDigest: appDigest.trim(), sourceCommit: sourceCommit.trim(), tag: tag.trim() },
  }),
});
function updateStatus(requestId: string) {
  return {
    queryKey: ['settings', 'app-update', 'status', requestId],
    queryFn: async (signal: AbortSignal, client: CoreClient) => {
      try {
        const response = await client.operations['app-update.status']({ requestId });
        signal.throwIfAborted();
        return response;
      } catch (error) {
        signal.throwIfAborted();
        throw safeUpdateError(error);
      }
    },
  };
}
const startUpdate = defineForm<string, Record<never, never>, null>()({
  ...deployment,
  result: updateStatus,
  id: 'app-update.start',
  operation: 'app-update.start',
  labels: {},
  words: 'the update was started',
  fixedId: async (id) => id,
  input: () => ({ maintenanceConsent: true }),
});

/** Deployment-admin App update: prepare a source, then start with maintenance consent. */
export function AppUpdateScreen() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const changes = useSentChanges(client);
  const recipient = useRecipient(client);
  const [review, setReview] = useState<PrepareAppUpdateResponse | null>(null);
  const source = changes.forms.bind(
    prepareUpdate,
    null,
    {
      revision: null,
      values: review
        ? { ...review.source, expectedCurrentImageId: review.expectedCurrentImageId }
        : emptySource,
    },
    queryClient
  );
  const { tag, sourceCommit, appDigest, expectedCurrentImageId } = source.values;
  const state = changes.read().findLast((s) => s.home === 'app-update');
  const key = state?.key ?? source.key;
  const pendingStart = held(state) && state?.operation === 'app-update.start';
  const [knownRequestId, setKnownRequestId] = useState(pendingStart ? state.requestId : '');
  const [maintenanceConsent, setMaintenanceConsent] = useState(false);

  const [diagnosticsDenied, setDiagnosticsDenied] = useState(false);

  const adminAccess = useQuery({
    queryKey: ['settings', 'app-update', 'admin-access'],
    queryFn: async ({ signal }) => {
      try {
        const credentials = await client.operations['credential.list']({});
        if (!credentials.canManageServerCredentials)
          throw new ApiCallError(403, 'Current deployment administrator authority is required.', {
            code: 'deployment_admin_required',
          });
        // Cached metadata and abandoned transports cannot admit a different mount.
        signal.throwIfAborted();
        return true;
      } catch (error) {
        signal.throwIfAborted();
        throw safeUpdateError(error);
      }
    },
    retry: false,
    refetchOnMount: 'always',
  });
  const admitted =
    adminAccess.isFetchedAfterMount && adminAccess.isSuccess && adminAccess.fetchStatus === 'idle';
  const externalDenial = isObservedAccessDenied(adminAccess.error) ? adminAccess.error : null;
  const diagnostics = useObservedQuery(
    {
      queryKey: ['settings', 'app-update', 'diagnostics'],
      queryFn: async ({ signal }) => {
        try {
          const response = await client.operations['diagnostics.app']({});
          signal.throwIfAborted();
          return response;
        } catch (error) {
          signal.throwIfAborted();
          throw safeUpdateError(error);
        }
      },
      enabled: admitted,
      retry: false,
      // This query first enables after admission, which must also refresh a fresh cache.
      staleTime: 0,
      refetchOnMount: 'always',
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: 60_000,
      externalError: externalDenial,
    }
  );
  useEffect(() => {
    // A transient error clear or a later 500 cannot revoke prior denial evidence.
    if (diagnostics.kind === 'denied') {
      setDiagnosticsDenied(true);
    } else if (
      diagnostics.kind === 'observed' &&
      !diagnostics.retained &&
      diagnostics.fetchStatus === 'idle'
    ) {
      setDiagnosticsDenied(false);
    }
  }, [diagnostics]);
  function prepare() {
    void source.send?.(undefined, {
      signal: recipient(),
      confirmed: (prepared) => {
        setReview(prepared);
        queryClient.removeQueries({
          queryKey: ['settings', 'app-update', 'status', prepared.requestId],
          exact: true,
        });
        setKnownRequestId(prepared.requestId);
        setMaintenanceConsent(false);
      },
    });
  }
  function start(requestId: string) {
    setMaintenanceConsent(false);
    void changes.forms
      .bind(startUpdate, requestId, { revision: null, values: {} }, queryClient)
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (started) => {
          setKnownRequestId(started.requestId);
        },
      });
  }
  const requestId = pendingStart ? state.requestId : knownRequestId.trim();
  const read = updateStatus(requestId);
  const refresh = useObservedQuery(
    {
      queryKey: read.queryKey,
      queryFn: async ({ signal }) => {
        const response = await read.queryFn(signal, client);
        changes.updateReceipt(key, response);
        return response;
      },
      enabled: false,
      retry: false,
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: 30_000,
      externalError: externalDenial,
    }
  );

  const canPrepare = Boolean(
    expectedCurrentImageId.trim() && sourceCommit.trim() && tag.trim() && appDigest.trim()
  );
  const status = refresh.kind === 'observed' ? refresh.data : null;
  const refreshError =
    refresh.kind === 'failed' || refresh.kind === 'denied'
      ? refresh.error
      : refresh.kind === 'observed'
        ? refresh.refreshError
        : null;
  const binding = reviewBinding(review, status, requestId);
  const error = refreshError;
  const denied =
    diagnosticsDenied || refresh.kind === 'denied' || isAccessDenied(adminAccess.error);
  const unconfigured = isUnconfigured(error) || state?.code === 'app_update_unconfigured';
  const blocked = denied || unconfigured;

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="App update"
        subtitle="Prepare one App update, then start replacement after explicit maintenance consent. The host applies the update and reports whether restoration was possible."
      />
      {!adminAccess.isFetchedAfterMount ||
      adminAccess.isPending ||
      adminAccess.fetchStatus !== 'idle' ? (
        <Skeleton lines={6} />
      ) : blocked ? (
        <EmptyState
          icon="key"
          title={denied ? 'Access denied' : 'App update unavailable'}
          hint={
            denied
              ? 'App update requires derived server-admin authority on the signed-in session.'
              : 'App update is disabled because deployment configuration is absent.'
          }
          action={
            <Button
              variant="secondary"
              onPress={() => {
                if (state) changes.dismiss(state);
                setMaintenanceConsent(false);
                void adminAccess.refetch().then((current) => {
                  if (current.isSuccess) {
                    void diagnostics.refetch({ cancelRefetch: false });
                    if (requestId) void refresh.refetch({ cancelRefetch: false });
                  }
                });
              }}
            >
              Retry
            </Button>
          }
        />
      ) : adminAccess.isError ? (
        <InlineAlert
          message="Couldn't verify deployment-admin authority."
          onRetry={() => void adminAccess.refetch()}
        />
      ) : (
        <>
          <ChangeStatus changes={changes} state={state} sources="home" />
          {error ? <InlineAlert message={errorMessage(error)} /> : null}
          <Card className="flex flex-col gap-2">
            <h2 className="text-sm font-bold text-fg-strong">Operational diagnostics</h2>
            {diagnostics.kind === 'loading' ||
            (diagnostics.isFetching && !diagnostics.isFetchedAfterMount) ? (
              <Skeleton lines={4} />
            ) : diagnostics.kind === 'failed' ? (
              <InlineAlert
                message="Operational diagnostics unavailable."
                onRetry={() => void diagnostics.refetch()}
              />
            ) : diagnostics.kind === 'denied' ? null : (
              <div className="text-xs text-fg-muted">
                {diagnostics.retained ? (
                  <InlineAlert
                    message="Couldn't refresh operational diagnostics. Retained values stay visible below."
                    onRetry={() => void diagnostics.refetch()}
                  />
                ) : null}
                <ObservedState
                  observedAt={diagnostics.observedAt}
                  retained={diagnostics.retained}
                  staleAfterMs={60_000}
                />
                <p>
                  Service availability:{' '}
                  {diagnostics.data.readiness?.serviceAvailability ?? 'unknown'}
                </p>
                <p>
                  Product-work readiness: {diagnostics.data.readiness?.productWork ?? 'unknown'}
                </p>
                <p>
                  Update readiness: {diagnostics.data.readiness?.update.state ?? 'unknown'} —
                  prepare required
                </p>
                <p>
                  Maintenance safety:{' '}
                  {diagnostics.data.readiness?.maintenanceSafety.state ?? 'unknown'}
                </p>
                <p>
                  Execution-host readiness:{' '}
                  {diagnostics.data.readiness?.executionHost.state ?? 'unknown'}; observation age{' '}
                  {diagnostics.data.readiness?.executionHost.observationAgeMs ?? 'unknown'} ms; not
                  a live probe
                </p>
                <p>freshEmpty does not establish deployment-wide idleness.</p>
              </div>
            )}
          </Card>
          <Card className="flex flex-col gap-4">
            <TextField
              label="Release tag"
              isDisabled={held(state)}
              value={tag}
              onChange={(tag) => source.edit({ tag })}
            />
            <TextField
              label="Published App digest"
              isDisabled={held(state)}
              value={appDigest}
              onChange={(appDigest) => source.edit({ appDigest })}
            />
            <TextField
              label="Release source commit"
              isDisabled={held(state)}
              value={sourceCommit}
              onChange={(sourceCommit) => source.edit({ sourceCommit })}
            />
            <TextField
              label="Expected current image"
              isDisabled={held(state)}
              value={expectedCurrentImageId}
              onChange={(expectedCurrentImageId) => source.edit({ expectedCurrentImageId })}
            />
            <Button
              isDisabled={!canPrepare || held(state)}
              onPress={() => {
                prepare();
              }}
            >
              Prepare
            </Button>
          </Card>
          <Card className="flex flex-col gap-3">
            <TextField
              label="Request ID"
              value={pendingStart ? requestId : knownRequestId}
              isDisabled={held(state)}
              onChange={(value) => {
                setKnownRequestId(value);
                setMaintenanceConsent(false);
                if (review && review.requestId !== value.trim()) {
                  setReview(null);
                }
              }}
            />
            <Button
              variant="secondary"
              isDisabled={!requestId || refresh.isFetching}
              onPress={() => {
                void refresh.refetch();
              }}
            >
              Refresh status
            </Button>
          </Card>
          {binding ? (
            <Card className="flex flex-col gap-3">
              <p className="text-sm text-fg">
                Prepared receipt{' '}
                <span className="font-bold text-fg-strong">{binding.requestId}</span>
              </p>
              <ReviewLines
                expectedCurrentImageId={binding.expectedCurrentImageId}
                source={binding.source}
              />
              {binding.approvalSummary ? (
                <div className="flex flex-col gap-1 text-xs text-fg-muted">
                  <p>{binding.approvalSummary.interruptionScope}</p>
                  <p>Observed current image {binding.approvalSummary.observedCurrentImageId}</p>
                  <p>
                    Maintenance safety: {binding.approvalSummary.safetyEvidence.preflight.state}
                  </p>
                  <p>Observed at {binding.approvalSummary.safetyEvidence.preflight.observedAt}</p>
                  <p>
                    Deployment bindings checked:{' '}
                    {String(binding.approvalSummary.safetyEvidence.deploymentBindings)}
                  </p>
                  {Object.entries(binding.approvalSummary.safetyEvidence.preflight.counts).map(
                    ([key, count]) => (
                      <p key={key}>
                        {key}: {count}
                      </p>
                    )
                  )}
                  {binding.approvalSummary.recoveryLimitations.map((limitation) => (
                    <p key={limitation}>{limitation}</p>
                  ))}
                  <p>Helper SHA-256 {binding.helperSha256 ?? 'unknown'}</p>
                </div>
              ) : (
                <p className="text-xs text-fg-muted">
                  Approval summary unavailable; prepare a new update.
                </p>
              )}
              <Switch
                isDisabled={held(state)}
                isSelected={maintenanceConsent}
                onChange={setMaintenanceConsent}
              >
                I consent to the maintenance interruption for this prepared source
              </Switch>
              <Button
                isDisabled={
                  !binding.approvalSummary || !maintenanceConsent || held(state) || !requestId
                }
                onPress={() => {
                  start(requestId);
                }}
              >
                Start update
              </Button>
            </Card>
          ) : null}
          {status ? (
            <StatusCard
              status={status}
              observedAt={refresh.kind === 'observed' ? refresh.observedAt : null}
              retained={refresh.kind === 'observed' && refresh.retained}
            />
          ) : null}
        </>
      )}
    </Page>
  );
}

function reviewBinding(
  review: PrepareAppUpdateResponse | null,
  status: AppUpdateStatusResponse | null,
  requestId: string
): {
  expectedCurrentImageId: string;
  requestId: string;
  source: AppUpdateSource;
  approvalSummary: AppUpdateApprovalSummary | null;
  helperSha256: string | null;
} | null {
  if (review && review.requestId === requestId) {
    return {
      approvalSummary: review.approvalSummary,
      helperSha256: review.helperSha256,
      expectedCurrentImageId: review.expectedCurrentImageId,
      requestId: review.requestId,
      source: review.source,
    };
  }
  if (status && status.requestId === requestId) {
    return {
      approvalSummary: status.approvalSummary ?? null,
      helperSha256: status.helperSha256 ?? null,
      expectedCurrentImageId: status.expectedCurrentImageId,
      requestId: status.requestId,
      source: status.source,
    };
  }
  return null;
}

function ReviewLines({
  expectedCurrentImageId,
  source,
}: {
  expectedCurrentImageId: string;
  source: AppUpdateSource;
}) {
  return (
    <div className="flex flex-col gap-1 text-xs text-fg-muted">
      <p>Tag {source.tag}</p>
      <p>Commit {source.sourceCommit}</p>
      <p>App digest {source.appDigest}</p>
      <p>Current image {expectedCurrentImageId}</p>
    </div>
  );
}

function StatusCard({
  status,
  observedAt,
  retained = false,
}: {
  status: AppUpdateStatusResponse;
  observedAt: string | null;
  retained?: boolean;
}) {
  const bootId = status.candidateBoot?.bootId ?? null;
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <StatusLight tone={statusTone(status.stage)}>{status.stage}</StatusLight>
        <span className="text-sm text-fg-muted">{status.outcome}</span>
      </div>
      <ObservedState observedAt={observedAt} retained={retained} staleAfterMs={30_000} />
      {status.jobId ? <p className="text-xs text-fg-muted">Job {status.jobId}</p> : null}
      {bootId ? <p className="text-xs text-fg-muted">Boot {bootId}</p> : null}
      {status.predicates ? (
        <ul className="flex flex-col gap-1 text-xs text-fg-muted">
          {PREDICATE_CHECKS.map(({ key, label }) => (
            <li key={key}>
              {label}: {formatPredicate(status.predicates?.[key] ?? null)}
            </li>
          ))}
        </ul>
      ) : null}
      {status.error ? <p className="text-sm text-fg">{status.error}</p> : null}
    </Card>
  );
}

const PREDICATE_CHECKS = [
  { key: 'imageMatch', label: 'Image match' },
  { key: 'sourceMatch', label: 'Source match' },
  { key: 'acceptingProductWork', label: 'Accepting product work' },
  { key: 'noBlockingReadiness', label: 'Readiness verified' },
  { key: 'newBoot', label: 'New boot' },
  { key: 'retainedAuthRead', label: 'Retained auth read' },
  { key: 'nanohostReady', label: 'NanoHost ready' },
  { key: 'helperReachable', label: 'Helper reachable' },
  { key: 'webAssets', label: 'Web assets' },
] as const;

function formatPredicate(value: boolean | null): string {
  if (value === null) {
    return 'Not applicable';
  }
  return value ? 'Yes' : 'No';
}

function statusTone(stage: AppUpdateStatusResponse['stage']): StatusTone {
  if (stage === 'succeeded') {
    return 'positive';
  }
  if (stage === 'failed' || stage === 'recovery_required' || stage === 'unknown') {
    return 'negative';
  }
  if (stage === 'launching' || stage === 'applying' || stage === 'verifying') {
    return 'informative';
  }
  return 'neutral';
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}

function isUnconfigured(error: unknown): boolean {
  return error instanceof ApiCallError && error.code === 'app_update_unconfigured';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'App update request failed.';
}

/** Admit only safe copy and the denial or configuration discriminator to error caches. */
function safeUpdateError(error: unknown): Error {
  if (isAccessDenied(error) && error instanceof ApiCallError) {
    return new ApiCallError(error.status, 'Administrator access required.');
  }
  if (isUnconfigured(error) && error instanceof ApiCallError) {
    return new ApiCallError(error.status, 'App update configuration is absent.', {
      code: 'app_update_unconfigured',
    });
  }
  return new Error(
    'App update request failed. If start was interrupted, its outcome may be unknown. Refresh the known request ID before another start.'
  );
}
