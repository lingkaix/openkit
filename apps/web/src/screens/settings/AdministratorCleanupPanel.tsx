import {
  type AdministratorCleanupHostCapacity,
  type AdministratorCleanupReadResponse,
  AdministratorCleanupReadResponseSchema,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import type { AdministratorCleanupSource } from '@openkit/protocol/retained';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useId } from 'react';
import { Disclosure, DisclosurePanel } from 'react-aria-components';
import { Link } from 'react-router-dom';
import { useCoreClient } from '../../app/core-client';
import { ActionButton, Button, Card, InlineAlert, Skeleton } from '../../primitives';

type AdministratorCleanupItem = AdministratorCleanupReadResponse['items'][number];

const SOURCE_LABELS: Record<AdministratorCleanupSource, string> = {
  'workspace-deletion': 'Workspace deletion',
  'workspace-registry': 'Workspace registry',
  'execution-attempt': 'Execution attempts',
  'backend-session': 'Backend sessions',
  'harness-handle': 'Harness handles',
  'sandbox-runtime': 'Sandbox runtimes',
  'worker-storage': 'Worker storage',
};

const COVERAGE_REASONS = {
  count_limit: 'Count limit reached',
  byte_limit: 'Byte limit reached',
  source_unavailable: 'Source unavailable',
  source_changed: 'Source changed during inspection',
} as const;

const FIELD_LABELS: Record<string, string> = {
  kind: 'Kind',
  workspaceId: 'Workspace ID',
  requestId: 'Request ID',
  attemptId: 'Attempt ID',
  threadId: 'Thread ID',
  turnId: 'Turn ID',
  harnessHandleId: 'Harness handle ID',
  launchId: 'Launch ID',
  participantState: 'Participant state',
  turnOccupied: 'Turn occupied',
  sandboxRuntimeId: 'Sandbox runtime ID',
  runtimeTargetId: 'Runtime target ID',
  storageRef: 'Storage reference',
  phase: 'Phase',
  retainedStaging: 'Retained staging',
  cleanedAt: 'Cleaned at',
  disposition: 'Disposition',
  state: 'State',
  workspaceHandoffState: 'Workspace handoff state',
  physicalCleanedAt: 'Physical cleanup recorded at',
  physicalEpochRelation: 'Physical Epoch relation',
  lifecycleState: 'Lifecycle state',
  cleanupState: 'Cleanup state',
  healthState: 'Health state',
  drainState: 'Drain state',
  revision: 'Revision',
  purgedAt: 'Purged at',
  registryStatus: 'Registry status',
  registryRevision: 'Registry revision',
  quarantineCheck: 'Quarantine check',
  dataRetained: 'Data retained',
  storageReclaimed: 'Storage reclaimed',
};

/** Scalar read-view fields keyed by projection field name. */
type ScalarFields = Record<string, string | number | boolean | null>;

/** Flatten registry retirement facts into scalar read-view fields. */
function workspaceRegistryStateFields(
  state: Extract<AdministratorCleanupItem, { source: 'workspace-registry' }>['state']
): ScalarFields {
  return {
    registryStatus: state.registryStatus,
    registryRevision: state.registryRevision,
    quarantineCheck: state.quarantineCheck,
    dataRetained: state.retirement?.dataRetained ?? null,
    storageReclaimed: state.retirement?.storageReclaimed ?? null,
  };
}

/** Select the scalar state fields shown for one cleanup source record. */
function scalarStateFields(item: AdministratorCleanupItem): ScalarFields {
  if (item.source === 'workspace-registry') {
    return workspaceRegistryStateFields(item.state);
  }
  return item.state;
}

/** Display only scalar fields from the validated, source-specific schema projection. */
function ObservationFields({
  fields,
}: {
  fields: Record<string, string | number | boolean | null>;
}) {
  return (
    <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
      {Object.entries(fields).map(([field, value]) => (
        <Fragment key={field}>
          <dt className="text-fg-muted">{FIELD_LABELS[field]}</dt>
          <dd className="min-w-0 break-words text-fg [overflow-wrap:anywhere]">
            {value === null
              ? 'Not recorded'
              : typeof value === 'boolean'
                ? value
                  ? 'Yes'
                  : 'No'
                : value}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** Preserve owner facts and exact inspection correlation without adding a cleanup action. */
function CleanupObservation({ item }: { item: AdministratorCleanupItem }) {
  return (
    <article
      aria-label={`${SOURCE_LABELS[item.source]} record`}
      className="min-w-0 border-t border-separator pt-3"
    >
      <div className="flex min-w-0 flex-col gap-3">
        <h4 className="text-sm font-bold text-fg-strong">Exact target</h4>
        <ObservationFields fields={item.target} />
        <h4 className="text-sm font-bold text-fg-strong">Source state</h4>
        <ObservationFields fields={scalarStateFields(item)} />
        <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
          <dt className="text-fg-muted">Source updated at</dt>
          <dd className="break-words text-fg">{item.sourceUpdatedAt ?? 'Unknown'}</dd>
          <dt className="text-fg-muted">Observed at</dt>
          <dd className="break-words text-fg">{item.observedAt}</dd>
        </dl>
        {item.evidence.kind === 'recorded' ? (
          <div className="text-sm text-fg">
            <p className="font-bold">Recorded evidence</p>
            <p>
              Recorded at: <time>{item.evidence.recordedAt}</time>
            </p>
            <p className="text-fg-muted">
              The evidence references this exact target. It does not establish an aggregate cleanup
              result.
            </p>
          </div>
        ) : (
          <p className="text-sm text-fg">Unknown evidence: {item.evidence.reason}</p>
        )}
        <Disclosure className="min-w-0">
          <ActionButton slot="trigger" isQuiet size="sm">
            Inspection correlation
          </ActionButton>
          <DisclosurePanel className="min-w-0 pt-2">
            <div className="flex min-w-0 flex-col gap-2 text-sm text-fg">
              <p className="text-fg-muted">
                Source record correlation only. This read provides no inspection or cleanup action.
              </p>
              <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                <dt className="text-fg-muted">Inspection kind</dt>
                <dd>{item.nextInspection.kind}</dd>
                <dt className="text-fg-muted">Source owner</dt>
                <dd className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {item.nextInspection.sourceOwner}
                </dd>
              </dl>
              <ObservationFields fields={item.nextInspection.target} />
            </div>
          </DisclosurePanel>
        </Disclosure>
      </div>
    </article>
  );
}

/** Displays per-Host Sandbox slot occupancy; advises restart or fencing only when every place is held without proof. */
function HostCapacityCard({ targets }: { targets: readonly AdministratorCleanupHostCapacity[] }) {
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h3 className="text-sm font-bold text-fg-strong">Host capacity</h3>
      {targets.length === 0 ? (
        <p className="text-sm text-fg-muted">No execution host targets recorded.</p>
      ) : (
        targets.map((target) => {
          const allHeldWithoutProof = target.heldUnprovedSlots >= target.slotCount;
          return (
            <article
              key={target.runtimeTargetId}
              aria-label={`Host capacity ${target.runtimeTargetId}`}
              className="flex min-w-0 flex-col gap-2 border-t border-separator pt-3"
            >
              <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
                <dt className="text-fg-muted">Runtime target ID</dt>
                <dd className="min-w-0 break-words text-fg [overflow-wrap:anywhere]">
                  {target.runtimeTargetId}
                </dd>
                <dt className="text-fg-muted">Connected</dt>
                <dd className="text-fg">{target.connected ? 'Yes' : 'No'}</dd>
                <dt className="text-fg-muted">Total places</dt>
                <dd className="text-fg">{target.slotCount}</dd>
                <dt className="text-fg-muted">Occupied places</dt>
                <dd className="text-fg">{target.occupiedSlots}</dd>
                <dt className="text-fg-muted">Closing places</dt>
                <dd className="text-fg">{target.closingSlots}</dd>
                <dt className="text-fg-muted">Held without stop proof</dt>
                <dd className="text-fg">{target.heldUnprovedSlots}</dd>
              </dl>
              {allHeldWithoutProof ? (
                <InlineAlert
                  message={
                    target.connected
                      ? 'Every place on this execution host is held without stop proof. Restart openkit-nanohost.service on that host to replace its Epoch and settle the held places; restarting interrupts any running work on that host.'
                      : 'Every place on this execution host is held without stop proof and the host is disconnected. Reconnect the host to settle the held places, or if the machine is gone for good, end it on the Hosts page.'
                  }
                  action={
                    target.connected ? undefined : (
                      <Link
                        to="/settings/hosts"
                        className="text-sm font-bold text-accent hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                      >
                        Open Hosts
                      </Link>
                    )
                  }
                />
              ) : null}
            </article>
          );
        })
      )}
    </Card>
  );
}

/** Read the seven canonical cleanup sources with current server-admin admission on each request. */
export function AdministratorCleanupPanel() {
  const client = useCoreClient();
  const headingId = useId();
  const query = useQuery({
    queryKey: ['settings', 'administrator-cleanup'],
    queryFn: async ({ signal }) => {
      try {
        // Strip unknown descriptive fields before TanStack Query admits response data to its cache.
        const response = await client.operations['administration.cleanup-read']({});
        signal.throwIfAborted();
        return AdministratorCleanupReadResponseSchema.parse(response);
      } catch (error) {
        // Server messages, validation issues and error details can contain private source data.
        if (error instanceof ApiCallError && (error.status === 401 || error.status === 403)) {
          throw new ApiCallError(error.status, 'Administrator access required.');
        }
        throw new Error('Cleanup inspection failed.');
      }
    },
    retry: false,
    refetchOnMount: 'always',
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const denied = query.error instanceof ApiCallError;

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-sm font-bold text-fg-strong">
          Cleanup observations
        </h2>
        <Button
          variant="secondary"
          isDisabled={query.isFetching}
          onPress={() => void query.refetch()}
        >
          {query.isError ? 'Retry cleanup inspection' : 'Refresh cleanup inspection'}
        </Button>
      </div>
      <p className="text-sm text-fg-muted">
        Read-only observations from existing source records. Terminal phases and Physical Epoch
        differences do not prove cleanup or permission to delete.
      </p>
      {/* Cached success does not establish current mount authority; refresh also hides older rows. */}
      {!query.isFetchedAfterMount || query.isPending || query.isFetching ? (
        <Skeleton lines={6} />
      ) : query.isError ? (
        <InlineAlert
          message={denied ? 'Administrator access required.' : 'Cleanup inspection failed.'}
        />
      ) : (
        <>
          <p className="text-sm text-fg">
            Observed at: <time>{query.data.observedAt}</time>
          </p>
          <p className="text-sm font-bold text-fg-strong">
            {query.data.incomplete ? 'Coverage incomplete' : 'Source coverage complete'}
          </p>
          <p className="text-sm text-fg-muted">
            Coverage describes record enumeration. It does not establish that resources are clean or
            safe to delete.
          </p>
          {query.data.hostCapacity !== undefined ? (
            <HostCapacityCard targets={query.data.hostCapacity} />
          ) : null}
          {query.data.sources.map((source) => (
            <Card key={source.source} className="flex min-w-0 flex-col gap-3">
              <h3 className="text-sm font-bold text-fg-strong">{SOURCE_LABELS[source.source]}</h3>
              <p className="text-sm text-fg">
                {source.availability === 'available' ? 'Available' : 'Unavailable'} ·{' '}
                {source.incomplete ? 'Incomplete coverage' : 'Complete coverage'}
              </p>
              {source.reasons.length > 0 ? (
                <ul className="list-inside list-disc text-sm text-fg-muted">
                  {source.reasons.map((reason) => (
                    <li key={reason}>{COVERAGE_REASONS[reason]}</li>
                  ))}
                </ul>
              ) : null}
              {query.data.items
                .filter((item) => item.source === source.source)
                .map((item) => (
                  <CleanupObservation key={JSON.stringify(item.target)} item={item} />
                ))}
              {!query.data.items.some((item) => item.source === source.source) ? (
                <p className="text-sm text-fg-muted">No records returned.</p>
              ) : null}
            </Card>
          ))}
        </>
      )}
    </section>
  );
}
