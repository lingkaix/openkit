import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { createRequestId } from '@openkit/core-client';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, CodeView, InlineAlert, Picker, type PickerOption } from '../../primitives';
import { useInstalledOutsideSystems } from './InstalledOutsideSystems';
import {
  classifyReadActionError,
  type ReadActionErrorState,
  safeOperationMessage,
} from './outside-systems-model';

type ActionSearchItem = OperationOutput<'action.search'>['items'][number];
type ConnectorSearchItem = ActionSearchItem & {
  readonly key: Extract<ActionSearchItem['key'], { readonly origin: 'connector' }>;
};

function readActionPinId(item: ConnectorSearchItem): string {
  const scopePart =
    item.key.scope.kind === 'server' ? 'server' : `workspace:${item.key.scope.workspaceId}`;
  return `${scopePart}:${item.key.entryId}:${item.key.actionId}:${item.version}:${item.bindingRevision}`;
}

/**
 * Find and run one read as the signed-in person.
 * The caller gives a new `key` when the reads belong to another system or Workspace.
 * A late answer then reaches a component that no longer exists.
 */
export function OutsideSystemReadTest({
  entryId,
  workspaceId,
  workspaces,
  onWorkspaceChange,
  hasRun,
  onRun,
}: {
  /** Empty lists the reads of every system. */
  readonly entryId: string;
  readonly workspaceId: string;
  readonly workspaces: PickerOption[];
  readonly onWorkspaceChange: (workspaceId: string) => void;
  readonly hasRun: boolean;
  readonly onRun: () => void;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const installed = useInstalledOutsideSystems();
  const [readSearchBusy, setReadSearchBusy] = useState(false);
  const [readSearchError, setReadSearchError] = useState<string | null>(null);
  const [readActions, setReadActions] = useState<
    readonly (ConnectorSearchItem & { endpoint: string })[]
  >([]);
  const [selectedReadKey, setSelectedReadKey] = useState('');
  const chosenRead = readActions.find((item) => readActionPinId(item) === selectedReadKey);
  const [readArgsText, setReadArgsText] = useState('{}');
  const [readRunBusy, setReadRunBusy] = useState(false);
  const [readRequestId, setReadRequestId] = useState<string | null>(null);
  const [readRunError, setReadRunError] = useState<ReadActionErrorState | null>(null);
  const [readValidationError, setReadValidationError] = useState<string | null>(null);
  const [readResult, setReadResult] = useState<{
    readonly value: string;
    readonly incomplete: boolean;
  } | null>(null);

  function clearRead() {
    setSelectedReadKey('');
    setReadArgsText('{}');
    setReadRequestId(null);
    setReadResult(null);
    setReadRunError(null);
    setReadValidationError(null);
  }

  async function handleFindReads() {
    if (!workspaceId) {
      setReadSearchError('Select a Workspace to search available read Actions.');
      return;
    }
    clearRead();
    setReadSearchError(null);
    setReadActions([]);
    setReadSearchBusy(true);
    try {
      const [found, catalog] = await Promise.all([
        client.operations['action.search']({
          workspaceId,
          query: entryId,
          limit: 50,
        }),
        installed.refetch(),
      ]);
      const connectorReads = found.items.filter(
        (item): item is ConnectorSearchItem =>
          item.key.origin === 'connector' &&
          item.key.scope.kind === 'server' &&
          item.effect === 'read' &&
          (!entryId || item.key.entryId === entryId)
      );
      // A proposal is not the destination of a live Action. Join the same version and binding that Core checks on use.
      const verified = connectorReads.flatMap((item) => {
        const entry = catalog.data?.entries.find((candidate) => candidate.id === item.key.entryId);
        const binding = entry?.binding;
        if (
          !binding?.enabled ||
          entry?.removed ||
          entry?.currentDigest !== item.version ||
          binding.revision !== item.bindingRevision ||
          !binding.connection.workspaceIds.includes(workspaceId) ||
          !('endpoint' in binding.connection)
        )
          return [];
        return [{ ...item, endpoint: binding.connection.endpoint }];
      });
      if (verified.length !== connectorReads.length) {
        setReadSearchError(
          'OpenKit could not verify the read destination for some Actions. Find read Actions again.'
        );
      }
      setReadActions(verified);
      const first = verified[0];
      setSelectedReadKey(first ? readActionPinId(first) : '');
    } catch (error) {
      setReadSearchError(safeOperationMessage(error, 'Could not list read Actions.'));
    } finally {
      setReadSearchBusy(false);
    }
  }

  async function handleRunRead() {
    if (!workspaceId || !chosenRead) {
      setReadValidationError('Search for and select a read Action first.');
      return;
    }
    let parsedArgs: Record<string, unknown>;
    try {
      const raw = JSON.parse(readArgsText.trim() || '{}');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Arguments must be a JSON object.');
      }
      parsedArgs = raw as Record<string, unknown>;
    } catch {
      setReadValidationError('Read arguments must be a valid JSON object.');
      return;
    }

    // Generate and show the request ID before submission so every read is independently trackable.
    const requestId = createRequestId();
    onRun();
    setReadRunBusy(true);
    setReadRequestId(requestId);
    setReadValidationError(null);
    setReadRunError(null);
    setReadResult(null);
    try {
      const response = await client.operations['action.read']({
        workspaceId,
        key: chosenRead.key,
        version: chosenRead.version,
        bindingRevision: chosenRead.bindingRevision,
        arguments: parsedArgs as OperationInput<'action.read'>['arguments'],
        requestId,
      });
      setReadResult({
        value: JSON.stringify(response.result, null, 2),
        incomplete: response.incomplete === true,
      });
    } catch (error) {
      const classified = classifyReadActionError(error, workspaceId, requestId);
      if (classified.kind === 'denied') {
        setReadActions([]);
        clearRead();
      }
      setReadRunError(classified);
    } finally {
      setReadRunBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-heading text-fg-strong">Test one read Action</h2>
        <p className="text-sm text-fg-muted">
          After turning on an outside system, find one of its read Actions and run it as your
          signed-in account to verify the result.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        {workspaces.length > 0 ? (
          <Picker
            label="Workspace"
            selectedKey={workspaceId}
            onSelectionChange={(key) => {
              if (key !== null && String(key) !== workspaceId) onWorkspaceChange(String(key));
            }}
            items={workspaces}
            isDisabled={connection.failed || readSearchBusy || readRunBusy}
          />
        ) : null}
        <Button
          variant="secondary"
          isDisabled={connection.failed || readSearchBusy || readRunBusy || !workspaceId}
          onPress={() => void handleFindReads()}
        >
          {readSearchBusy ? 'Searching read Actions…' : 'Find read Actions'}
        </Button>
      </div>

      {readSearchError ? <InlineAlert message={readSearchError} /> : null}

      {readActions.length > 0 ? (
        <div className="flex flex-col gap-3">
          <Picker
            label="Read Action"
            selectedKey={selectedReadKey}
            onSelectionChange={(key) => {
              if (key !== null) {
                clearRead();
                setSelectedReadKey(String(key));
              }
            }}
            items={readActions.map((item) => ({
              id: readActionPinId(item),
              label: `${item.key.entryId} · ${item.key.actionId}`,
            }))}
            isDisabled={connection.failed || readRunBusy}
          />
          <div className="flex flex-col gap-1">
            <label htmlFor="outside-system-read-args" className="ok-field-label text-fg-muted">
              Read arguments (JSON)
            </label>
            <textarea
              id="outside-system-read-args"
              rows={3}
              value={readArgsText}
              onChange={(event) => setReadArgsText(event.currentTarget.value)}
              disabled={connection.failed || readRunBusy}
              className="w-full resize-y rounded-ok border border-border bg-card px-3 py-2 font-mono text-xs text-fg outline-none transition-colors hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
            />
          </div>
          <p className="text-xs text-fg-muted">
            {chosenRead &&
              (hasRun
                ? `Running this read contacts ${chosenRead.endpoint} using your signed-in account.`
                : `On this page: Running this read contacts ${chosenRead.endpoint} for the first time using your signed-in account.`)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              isDisabled={connection.failed || readRunBusy || !chosenRead}
              onPress={() => void handleRunRead()}
            >
              {readRunBusy ? 'Running read…' : 'Run read'}
            </Button>
          </div>
        </div>
      ) : null}

      {readRequestId ? (
        <p className="break-all text-xs text-fg-muted">Request ID: {readRequestId}</p>
      ) : null}

      {readValidationError ? <InlineAlert message={readValidationError} /> : null}

      {readRunError?.kind === 'approval-required' ? (
        <InlineAlert
          variant="notice"
          title="Waiting for approval"
          message={
            <div className="flex flex-col gap-2">
              <p>
                Waiting for approval. OpenKit hasn’t contacted{' '}
                {chosenRead?.endpoint ?? 'this system'}.
              </p>
              <p>
                <Link
                  className="text-accent underline"
                  to={`/w/${readRunError.workspaceId}/t/${readRunError.threadId}`}
                >
                  View request
                </Link>
              </p>
            </div>
          }
        />
      ) : readRunError?.kind === 'approval-running' ? (
        <InlineAlert
          variant="notice"
          title="Approval in progress"
          message="This request is waiting on an approval that is already running. Check the original request before starting another read."
        />
      ) : readRunError?.kind === 'unknown' ? (
        <InlineAlert
          variant="notice"
          title="Outcome unknown"
          message={
            <div className="flex flex-col gap-2">
              <p>
                We can’t confirm whether the read finished. Check this request in{' '}
                {workspaces.find((w) => w.id === readRunError.workspaceId)?.label ??
                  readRunError.workspaceId}{' '}
                before starting another read.
              </p>
              <p>
                <Link
                  className="text-accent underline"
                  to={`/workspace/usage?workspaceId=${encodeURIComponent(readRunError.workspaceId)}&requestId=${encodeURIComponent(readRunError.requestId)}`}
                >
                  View activity
                </Link>
              </p>
            </div>
          }
        />
      ) : readRunError ? (
        <InlineAlert message={readRunError.message} />
      ) : null}

      {readResult ? (
        <div className="flex flex-col gap-2">
          {readResult.incomplete ? (
            <InlineAlert
              variant="notice"
              title="Incomplete result"
              message="The report stops at the last page OpenKit could read."
            />
          ) : null}
          <p className="text-xs text-fg-muted">
            Outside data — treat text from an outside system as untrusted.
          </p>
          <CodeView label="Read result" value={readResult.value} />
        </div>
      ) : null}
    </Card>
  );
}
