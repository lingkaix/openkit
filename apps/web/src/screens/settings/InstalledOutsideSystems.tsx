import { type ConfigReadSet, sameConfigReadSet } from '@openkit/app-api-schemas';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  InlineAlert,
  ListRow,
  StatusLight,
  TextField,
} from '../../primitives';
import {
  type ConnectorInspectOutput,
  classifyActivationError,
  type SelectedAudiences,
  safeOperationMessage,
} from './outside-systems-model';
import { redactSecretShapedText } from './secret-safe';

/** Outside systems on the Server. It holds what the Server lists and nothing about a review. */
export function useInstalledOutsideSystems() {
  const client = useCoreClient();
  return useQuery({
    queryKey: ['settings', 'outside-systems', 'connector-list'],
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        return await client.operations['administration.connector-list']({});
      } catch {
        return null;
      }
    },
  });
}

function formatAudiences(audiences: SelectedAudiences): string {
  const parts: string[] = [];
  if (audiences.people) parts.push('People and their agents');
  if (audiences.workers) parts.push('Workers');
  return parts.length > 0 ? parts.join(', ') : 'None';
}

/** Inspect an outside system on the Server, or turn it off. Independent of a review. */
export function InstalledOutsideSystems({
  entryId,
  onEntryIdChange,
}: {
  readonly entryId: string;
  readonly onEntryIdChange: (entryId: string) => void;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const installed = useInstalledOutsideSystems();
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<ConnectorInspectOutput | null>(null);
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableNotice, setDisableNotice] = useState<string | null>(null);
  const [disableUnknown, setDisableUnknown] = useState(false);
  const disableRequestRef = useRef<{
    readonly entryId: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly requestId: string;
  } | null>(null);

  async function handleInspectInstalled(overrideEntryId?: string) {
    const target = (overrideEntryId ?? entryId).trim();
    if (!target) {
      setInspectError('Enter the entry ID of an installed outside system.');
      return;
    }
    if (overrideEntryId) onEntryIdChange(target);
    setInspectBusy(true);
    setInspectError(null);
    setDisableNotice(null);
    setDisableUnknown(false);
    try {
      const result = await client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: target,
      });
      setInspected(result);
      if (
        disableRequestRef.current &&
        (disableRequestRef.current.entryId !== result.entry.id ||
          !sameConfigReadSet(disableRequestRef.current.expectedReadSet, result.readSet) ||
          !result.entry.binding?.enabled)
      ) {
        disableRequestRef.current = null;
      }
    } catch (error) {
      setInspected(null);
      setInspectError(
        error instanceof ApiCallError && [401, 403].includes(error.status)
          ? 'Ask a Server administrator to inspect the current settings.'
          : safeOperationMessage(error, 'Could not inspect that outside system.')
      );
    } finally {
      setInspectBusy(false);
    }
  }

  async function handleDisableInstalled() {
    if (!inspected || disableBusy) return;
    setDisableBusy(true);
    setDisableNotice(null);
    setInspectError(null);

    const existing = disableRequestRef.current;
    const requestId =
      existing &&
      existing.entryId === inspected.entry.id &&
      sameConfigReadSet(existing.expectedReadSet, inspected.readSet)
        ? existing.requestId
        : createRequestId();
    disableRequestRef.current = {
      entryId: inspected.entry.id,
      expectedReadSet: inspected.readSet,
      requestId,
    };

    let disabledRevision: number;
    try {
      const result = await client.operations['administration.connector-disable']({
        catalogScope: { kind: 'server' },
        entryId: inspected.entry.id,
        expectedReadSet: inspected.readSet,
        requestId,
      });
      disabledRevision = result.revision;
      disableRequestRef.current = null;
      setDisableUnknown(false);
    } catch (error) {
      const kind = classifyActivationError(error);
      if (kind === 'denied') {
        setInspectError('Ask a Server administrator to turn off this system.');
      } else if (kind === 'unknown') {
        setDisableUnknown(true);
        setInspectError(
          'Reply lost while turning off this outside system. Inspect the system first to check whether it is already off before trying again.'
        );
      } else {
        disableRequestRef.current = null;
        setInspectError(safeOperationMessage(error, 'Could not turn off that outside system.'));
      }
      setDisableBusy(false);
      return;
    }

    setDisableNotice(
      `Turned off ${inspected.entry.id} at catalog revision ${disabledRevision}. Later calls will stop.`
    );
    try {
      const refreshed = await client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: inspected.entry.id,
      });
      setInspected(refreshed);
      await installed.refetch();
    } catch {
      setInspectError(
        `Turned off ${inspected.entry.id}, but OpenKit could not reload its updated details. Select Inspect system to refresh.`
      );
    } finally {
      setDisableBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-heading text-fg-strong">Inspect an installed system</h2>
        <p className="text-sm text-fg-muted">
          Look up a Server outside system by entry ID to check its active version or turn it off for
          later calls.
        </p>
      </div>
      {(installed.data?.entries.length ?? 0) > 0 ? (
        <div className="flex flex-col gap-1">
          {installed.data!.entries.map((entry) => (
            <ListRow key={entry.id} className="flex-wrap">
              <div className="min-w-0 flex-1">
                <p className="font-mono text-sm font-bold text-fg-strong">{entry.id}</p>
                <p className="text-xs text-fg-muted">
                  {entry.binding
                    ? `${entry.binding.connection.endpoint} · Account ${redactSecretShapedText(entry.binding.connection.accountId)}`
                    : 'Saved on Server'}
                </p>
              </div>
              <StatusLight
                tone={entry.removed ? 'neutral' : entry.binding?.enabled ? 'positive' : 'notice'}
                size="sm"
              >
                {entry.removed ? 'Removed' : entry.binding?.enabled ? 'Active' : 'Inactive'}
              </StatusLight>
              <ActionButton
                isDisabled={connection.failed || inspectBusy}
                onPress={() => void handleInspectInstalled(entry.id)}
              >
                Inspect
              </ActionButton>
            </ListRow>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        <TextField
          label="Installed entry ID"
          value={entryId}
          onChange={onEntryIdChange}
          placeholder="issue-tracker"
          isDisabled={connection.failed || inspectBusy}
        />
        <Button
          variant="secondary"
          isDisabled={connection.failed || inspectBusy || !entryId.trim()}
          onPress={() => void handleInspectInstalled()}
        >
          {inspectBusy ? 'Inspecting…' : 'Inspect system'}
        </Button>
      </div>
      {inspectError ? <InlineAlert message={inspectError} /> : null}
      {disableNotice ? (
        <p role="status" className="text-sm text-fg">
          {disableNotice}
        </p>
      ) : null}
      {inspected ? (
        <div className="flex flex-col gap-2 border-t border-separator pt-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-bold text-fg-strong">{inspected.entry.id}</p>
              <p className="text-xs text-fg-muted">
                Catalog revision {inspected.revision} · {inspected.versions.length} retained{' '}
                {inspected.versions.length === 1 ? 'version' : 'versions'}
              </p>
            </div>
            <StatusLight
              tone={
                inspected.entry.removed
                  ? 'neutral'
                  : inspected.entry.binding?.enabled
                    ? 'positive'
                    : 'notice'
              }
              size="sm"
            >
              {inspected.entry.removed
                ? 'Removed'
                : inspected.entry.binding?.enabled
                  ? 'Active'
                  : 'Inactive'}
            </StatusLight>
          </div>
          {inspected.entry.binding ? (
            <p className="text-xs text-fg-muted">
              Binding revision {inspected.entry.binding.revision}
              {` · ${inspected.entry.binding.connection.endpoint} · Account ${redactSecretShapedText(inspected.entry.binding.connection.accountId)} · Audiences: ${formatAudiences(inspected.entry.binding.connection.audiences)}`}
            </p>
          ) : null}
          {inspected.entry.binding?.enabled && !inspected.entry.removed ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <ActionButton
                isDisabled={connection.failed || disableBusy || disableUnknown}
                onPress={() => void handleDisableInstalled()}
              >
                {disableBusy ? 'Turning off…' : 'Turn off system'}
              </ActionButton>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
