import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import {
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Picker,
  RadioGroup,
  Skeleton,
  Switch,
  TextField,
} from '../../primitives';
import { accountChannelsKey } from '../account/session';
import {
  buildTargetLabels,
  buildThreadLabels,
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelOneTimeSecret,
  type ChannelProgramRecord,
  type ChannelRecord,
  type ChannelWorkspaceOption,
  formatConnectionDirection,
  formatConnectionOwner,
  programRequiresVaultSetup,
  workspaceLabelFor,
} from './my-channels-model';

/**
 * Displays a one-time connection key or confirmation code once.
 * Never persists the value outside local state; closing immediately wipes it in the caller.
 */
export function OneTimeSecretDialog({
  secret,
  onClose,
}: {
  readonly secret: ChannelOneTimeSecret;
  readonly onClose: () => void;
}) {
  const [reveal, setReveal] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');
  const isKey = secret.kind === 'connection-key';

  async function copyValue() {
    setCopyState('busy');
    try {
      await navigator.clipboard.writeText(secret.value);
      setCopyState('done');
    } catch {
      setCopyState('failed');
    }
  }

  return (
    <Modal
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog
        title={isKey ? 'Copy this connection key now' : 'Send this confirmation code now'}
        closeLabel="Close"
      >
        {isKey ? (
          <p>
            Store this key for <strong>{secret.connectionName}</strong> securely and supply it to
            your program. Start the program and wait until it shows Ready before asking for a
            confirmation code. Once you close this window, you cannot view this key again.
          </p>
        ) : (
          <p>
            Send this code from your outside account on <strong>{secret.connectionName}</strong>{' '}
            within 10 minutes, then select Refresh to confirm the account. Codes are cleared if the
            server restarts, and once you close this window this code is not shown again.
          </p>
        )}
        <Switch isSelected={reveal} onChange={setReveal}>
          {isKey ? 'Reveal key' : 'Reveal confirmation code'}
        </Switch>
        {reveal ? (
          <TextField
            label={isKey ? 'Connection key' : 'Confirmation code'}
            value={secret.value}
            autoComplete="off"
            isReadOnly
          />
        ) : null}
        {copyState === 'done' ? <p role="status">Copied to clipboard.</p> : null}
        {copyState === 'failed' ? (
          <InlineAlert
            message={`Couldn't copy the ${isKey ? 'key' : 'code'}. Reveal it and copy it manually.`}
          />
        ) : null}
        <DialogFooter>
          <Button
            variant="secondary"
            isDisabled={copyState === 'busy'}
            onPress={() => void copyValue()}
          >
            Copy
          </Button>
          <Button variant="primary" slot="close">
            Done
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

export type ChannelDialogMode =
  | { readonly kind: 'open' }
  | { readonly kind: 'change-inside'; readonly channel: ChannelRecord }
  | { readonly kind: 'change-outside'; readonly channel: ChannelRecord };

function isConnectionCompatibleForOutside(
  connection: ChannelConnectionRecord,
  inside: ChannelInsideTarget
): boolean {
  if (!connection.enabled || !connection.ready || connection.input === null) return false;
  if (inside.kind === 'agent') {
    if (connection.input !== true) return false;
    if (connection.owner.kind === 'workspace' && connection.owner.id !== inside.workspace) {
      return false;
    }
    return true;
  }
  if (connection.owner.kind === 'workspace') {
    const scoped = inside.workspaces;
    return Boolean(scoped && scoped.length === 1 && scoped[0] === connection.owner.id);
  }
  return true;
}

/** Dialog for opening a Channel or changing its inside or outside end without silent substitution. */
export function ChannelFormDialog({
  mode,
  generation,
  callerUserId,
  connections,
  programs,
  workspaces,
  workspaceLabels,
  connectionLabels,
  disconnected,
  busy,
  checkingList,
  error,
  uncertainError,
  onCheckCurrentList,
  onCancel,
  onSubmitOpen,
  onSubmitInside,
  onSubmitOutside,
}: {
  readonly mode: ChannelDialogMode;
  readonly generation: number;
  readonly callerUserId: string;
  readonly connections: readonly ChannelConnectionRecord[];
  readonly programs: readonly ChannelProgramRecord[];
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly workspaceLabels: ReadonlyMap<string, string>;
  readonly connectionLabels: ReadonlyMap<string, string>;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly checkingList: boolean;
  readonly error: string | null;
  readonly uncertainError: string | null;
  readonly onCheckCurrentList: () => Promise<void>;
  readonly onCancel: () => void;
  readonly onSubmitOpen: (input: {
    readonly connection: string;
    readonly inside: ChannelInsideTarget;
    readonly place?: string;
  }) => Promise<void>;
  readonly onSubmitInside: (channelId: string, inside: ChannelInsideTarget) => Promise<void>;
  readonly onSubmitOutside: (
    channelId: string,
    connection: string,
    place?: string
  ) => Promise<void>;
}) {
  const client = useCoreClient();
  const initialChannel = mode.kind === 'open' ? null : mode.channel;
  const showsOutside = mode.kind === 'open' || mode.kind === 'change-outside';
  const showsInside = mode.kind === 'open' || mode.kind === 'change-inside';

  const readyConnections = connections.filter(
    (item) => item.enabled && item.ready && item.input !== null
  );
  const selectableConnections =
    mode.kind === 'change-outside'
      ? readyConnections.filter((item) =>
          isConnectionCompatibleForOutside(item, mode.channel.inside)
        )
      : readyConnections;

  const initialConnectionId =
    mode.kind === 'change-inside'
      ? mode.channel.connection
      : mode.kind === 'change-outside'
        ? selectableConnections.some((item) => item.id === mode.channel.connection)
          ? mode.channel.connection
          : ''
        : selectableConnections.length === 1
          ? selectableConnections[0]!.id
          : '';

  const [connectionId, setConnectionId] = useState<string>(initialConnectionId);
  const [place, setPlace] = useState<string>('');
  const [insideKind, setInsideKind] = useState<'inbox' | 'agent'>(
    initialChannel?.inside.kind ?? 'inbox'
  );
  const [inboxAllWorkspaces, setInboxAllWorkspaces] = useState<boolean>(
    initialChannel?.inside.kind === 'inbox' ? initialChannel.inside.workspaces === null : true
  );
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<string[]>(
    initialChannel?.inside.kind === 'inbox' && initialChannel.inside.workspaces
      ? [...initialChannel.inside.workspaces]
      : []
  );
  const [agentWorkspaceId, setAgentWorkspaceId] = useState<string>(
    initialChannel?.inside.kind === 'agent'
      ? initialChannel.inside.workspace
      : workspaces.length === 1
        ? workspaces[0]!.id
        : ''
  );
  const [agentThreadId, setAgentThreadId] = useState<string>(
    initialChannel?.inside.kind === 'agent' ? initialChannel.inside.thread : ''
  );
  const [agentTargetRef, setAgentTargetRef] = useState<string>(
    initialChannel?.inside.kind === 'agent' ? initialChannel.inside.target : ''
  );

  // Inside edits always stay bound to the Channel's actual connection, even if disabled.
  const selectedConnection =
    mode.kind === 'change-inside'
      ? connections.find((item) => item.id === mode.channel.connection)
      : connections.find((item) => item.id === connectionId);

  const negotiatedInput = selectedConnection?.input ?? null;
  const isSendOnlyConnection = negotiatedInput === false;
  const workspaceScopedConnectionId =
    selectedConnection?.owner.kind === 'workspace' ? selectedConnection.owner.id : null;

  const workspaceOptionsForAgent = workspaceScopedConnectionId
    ? workspaces.filter((item) => item.id === workspaceScopedConnectionId)
    : workspaces;

  const agentWorkspaceAvailable =
    agentWorkspaceId.length > 0 &&
    workspaceOptionsForAgent.some((item) => item.id === agentWorkspaceId);

  const threadsQuery = useQuery({
    queryKey: [...accountChannelsKey, 'picker-threads', generation, callerUserId, agentWorkspaceId],
    enabled: showsInside && insideKind === 'agent' && agentWorkspaceAvailable,
    queryFn: ({ signal }) =>
      client.operations['thread.list']({ workspaceId: agentWorkspaceId }, { signal }),
    retry: false,
  });

  const threads = (threadsQuery.data?.items ?? []).filter(
    (item) =>
      item.status === 'active' && (!workspaceScopedConnectionId || item.visibility !== 'private')
  );
  const threadLabels = buildThreadLabels(threads);
  const threadSelectionValid =
    threadsQuery.isSuccess &&
    agentThreadId.length > 0 &&
    threads.some((item) => item.id === agentThreadId);

  const targetsQuery = useQuery({
    queryKey: [
      ...accountChannelsKey,
      'picker-targets',
      generation,
      callerUserId,
      agentWorkspaceId,
      agentThreadId,
    ],
    enabled: showsInside && insideKind === 'agent' && threadSelectionValid,
    queryFn: ({ signal }) =>
      client.operations['conversation.targets'](
        { workspaceId: agentWorkspaceId, threadId: agentThreadId },
        { signal }
      ),
    retry: false,
  });

  // Channels connect only to agents that answer in the same Thread.
  const targets = (targetsQuery.data?.targets ?? []).filter(
    (item) => item.kind !== 'new-task-worker'
  );
  const targetLabels = buildTargetLabels(targets);
  const targetSelectionValid =
    targetsQuery.isSuccess &&
    agentTargetRef.length > 0 &&
    targets.some((item) => item.targetRef === agentTargetRef);

  const availableWorkspaceIdSet = new Set(workspaces.map((item) => item.id));
  const missingSelectedWorkspaces = selectedWorkspaceIds.filter(
    (id) => !availableWorkspaceIdSet.has(id)
  );
  const agentCannotUseSendOnly = insideKind === 'agent' && isSendOnlyConnection;
  const originalThreadMissing =
    mode.kind === 'change-inside' &&
    insideKind === 'agent' &&
    agentThreadId.length > 0 &&
    threadsQuery.isSuccess &&
    !threads.some((item) => item.id === agentThreadId);
  const originalTargetMissing =
    mode.kind === 'change-inside' &&
    insideKind === 'agent' &&
    threadSelectionValid &&
    agentTargetRef.length > 0 &&
    targetsQuery.isSuccess &&
    !targets.some((item) => item.targetRef === agentTargetRef);
  const originalWorkspaceMissing =
    mode.kind === 'change-inside' &&
    insideKind === 'agent' &&
    agentWorkspaceId.length > 0 &&
    !agentWorkspaceAvailable;

  function handleConnectionSelect(nextId: string) {
    setConnectionId(nextId);
    const nextConn = connections.find((item) => item.id === nextId);
    if (!nextConn) return;
    if (mode.kind === 'open') {
      if (nextConn.input === false && insideKind === 'agent') {
        setInsideKind('inbox');
      }
      if (nextConn.owner.kind === 'workspace') {
        setInboxAllWorkspaces(false);
        setSelectedWorkspaceIds([nextConn.owner.id]);
        setAgentWorkspaceId(nextConn.owner.id);
        setAgentThreadId('');
        setAgentTargetRef('');
      }
    }
  }

  function toggleWorkspace(id: string) {
    setSelectedWorkspaceIds((current) => {
      const cleaned = current.filter((item) => availableWorkspaceIdSet.has(item));
      return cleaned.includes(id) ? cleaned.filter((item) => item !== id) : [...cleaned, id];
    });
  }

  function buildInside(): ChannelInsideTarget | null {
    if (insideKind === 'inbox') {
      if (workspaceScopedConnectionId) {
        return { kind: 'inbox', workspaces: [workspaceScopedConnectionId] };
      }
      if (inboxAllWorkspaces) {
        return { kind: 'inbox', workspaces: null };
      }
      if (missingSelectedWorkspaces.length > 0) return null;
      return selectedWorkspaceIds.length > 0
        ? { kind: 'inbox', workspaces: selectedWorkspaceIds }
        : null;
    }
    if (agentCannotUseSendOnly) return null;
    if (!agentWorkspaceAvailable || !threadSelectionValid || !targetSelectionValid) return null;
    return {
      kind: 'agent',
      workspace: agentWorkspaceId,
      thread: agentThreadId,
      target: agentTargetRef,
    };
  }

  const trimmedPlace = place.trim();
  const outsideReady =
    !showsOutside ||
    (connectionId.length > 0 &&
      selectableConnections.some((item) => item.id === connectionId) &&
      (!isSendOnlyConnection || trimmedPlace.length > 0));
  const builtInside = showsInside ? buildInside() : null;
  const insideReady = !showsInside || (builtInside !== null && !agentCannotUseSendOnly);
  const canSubmit = !busy && !disconnected && !uncertainError && outsideReady && insideReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'open' && builtInside) {
      await onSubmitOpen({
        connection: connectionId,
        inside: builtInside,
        ...(isSendOnlyConnection ? { place: trimmedPlace } : {}),
      });
      return;
    }
    if (mode.kind === 'change-inside' && builtInside) {
      await onSubmitInside(mode.channel.id, builtInside);
      return;
    }
    if (mode.kind === 'change-outside') {
      await onSubmitOutside(
        mode.channel.id,
        connectionId,
        isSendOnlyConnection ? trimmedPlace : undefined
      );
    }
  }

  const title =
    mode.kind === 'open'
      ? 'Open channel'
      : mode.kind === 'change-inside'
        ? 'Change destination'
        : 'Change outside end';

  const submitLabel =
    mode.kind === 'open'
      ? 'Start confirmation'
      : mode.kind === 'change-inside'
        ? 'Save destination'
        : 'Start confirmation';

  return (
    <Modal
      isOpen
      size="M"
      onOpenChange={(open) => {
        if (!open && !busy && !checkingList) onCancel();
      }}
    >
      <Dialog title={title} closeLabel="Close">
        {disconnected ? (
          <InlineAlert
            variant="notice"
            message="Disconnected. Changes are disabled until you reconnect."
          />
        ) : null}

        {showsOutside ? (
          selectableConnections.length === 0 ? (
            <InlineAlert
              variant="notice"
              message="No compatible connection is ready right now. Start the connection program and wait until it shows Ready before starting confirmation."
            />
          ) : (
            <>
              <Picker
                label="Connection"
                placeholder="Choose a connection…"
                items={selectableConnections.map((item) => {
                  const prog = programs.find((p) => p.id === item.program);
                  const display = connectionLabels.get(item.id) ?? item.name;
                  const alreadyQualified = display !== item.name;
                  return {
                    id: item.id,
                    label: alreadyQualified
                      ? `${display} · ${formatConnectionDirection(item.input)}`
                      : `${display} · ${prog?.name ?? item.program} · ${formatConnectionDirection(item.input)} · ${formatConnectionOwner(item.owner, workspaceLabels, callerUserId)}`,
                  };
                })}
                selectedKey={connectionId || null}
                onSelectionChange={(key) => handleConnectionSelect(String(key ?? ''))}
                isDisabled={busy || disconnected || Boolean(uncertainError)}
              />
              {connectionId && isSendOnlyConnection ? (
                <TextField
                  label="Destination address"
                  value={place}
                  onChange={setPlace}
                  placeholder="name@example.com"
                  description="OpenKit will start a confirmation for this destination. Once the code arrives there, enter it within 10 minutes."
                  isDisabled={busy || disconnected || Boolean(uncertainError)}
                />
              ) : connectionId ? (
                <p className="text-xs text-fg-muted">
                  OpenKit will show a one-time confirmation code valid for 10 minutes (cleared if
                  the server restarts) for you to send from your outside place.
                </p>
              ) : null}
              {mode.kind === 'change-outside' ? (
                <p className="text-xs text-fg-muted">
                  Changing the outside end replaces this channel&apos;s access and requires fresh
                  confirmation before messages resume.
                </p>
              ) : null}
            </>
          )
        ) : null}

        {showsInside ? (
          <>
            {mode.kind === 'change-inside' && !selectedConnection ? (
              <InlineAlert
                variant="notice"
                message="The connection for this channel is not currently listed. Check the destination carefully before saving."
              />
            ) : null}

            {agentCannotUseSendOnly ? (
              <InlineAlert
                variant="notice"
                message="This connection is send-only and cannot deliver incoming messages to an agent. Choose Inbox instead."
              />
            ) : null}

            <RadioGroup
              label="What this channel connects to"
              value={insideKind}
              onChange={(value) => {
                const next = value === 'agent' ? 'agent' : 'inbox';
                setInsideKind(next);
                if (next === 'agent' && workspaceScopedConnectionId) {
                  setAgentWorkspaceId(workspaceScopedConnectionId);
                  setAgentThreadId('');
                  setAgentTargetRef('');
                }
              }}
              isDisabled={busy || disconnected || Boolean(uncertainError)}
              items={[
                {
                  id: 'inbox',
                  label: 'Inbox',
                  content: (
                    <>
                      <span className="font-bold text-fg-strong">Inbox</span>
                      <span className="text-xs text-fg-muted">
                        Receive fixed notices and links for items waiting on you.
                      </span>
                    </>
                  ),
                },
                ...(!isSendOnlyConnection || insideKind === 'agent'
                  ? [
                      {
                        id: 'agent',
                        label: 'Agent in a Thread',
                        content: (
                          <>
                            <span className="font-bold text-fg-strong">Agent in a Thread</span>
                            <span className="text-xs text-fg-muted">
                              Send messages to one agent in a Thread and receive its replies.
                            </span>
                          </>
                        ),
                      },
                    ]
                  : []),
              ]}
            />

            {insideKind === 'inbox' ? (
              workspaceScopedConnectionId ? (
                <p className="text-xs text-fg-muted">
                  This Workspace connection serves only{' '}
                  <strong>{workspaceLabelFor(workspaceScopedConnectionId, workspaceLabels)}</strong>
                  .
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  <RadioGroup
                    label="Workspaces included"
                    value={inboxAllWorkspaces ? 'all' : 'selected'}
                    onChange={(value) => setInboxAllWorkspaces(value === 'all')}
                    isDisabled={busy || disconnected || Boolean(uncertainError)}
                    items={[
                      { id: 'all', label: 'All my Workspaces' },
                      { id: 'selected', label: 'Selected Workspaces only' },
                    ]}
                  />
                  {!inboxAllWorkspaces ? (
                    <>
                      {missingSelectedWorkspaces.length > 0 ? (
                        <InlineAlert
                          variant="notice"
                          message="One or more previously selected Workspaces are no longer available. Choose from your current Workspaces below before saving."
                        />
                      ) : null}
                      {workspaces.length === 0 ? (
                        <p className="text-xs text-fg-muted">No Workspaces are available yet.</p>
                      ) : (
                        <div className="flex flex-col gap-1.5 pl-1">
                          {workspaces.map((ws) => (
                            <Switch
                              key={ws.id}
                              isSelected={selectedWorkspaceIds.includes(ws.id)}
                              onChange={() => toggleWorkspace(ws.id)}
                              isDisabled={busy || disconnected || Boolean(uncertainError)}
                            >
                              {workspaceLabelFor(ws.id, workspaceLabels)}
                            </Switch>
                          ))}
                        </div>
                      )}
                    </>
                  ) : null}
                </div>
              )
            ) : (
              <div className="flex flex-col gap-3">
                {originalWorkspaceMissing ? (
                  <InlineAlert
                    variant="notice"
                    message="The current Workspace is no longer available for this connection. Choose another Workspace below before saving."
                  />
                ) : null}
                <Picker
                  label="Workspace"
                  placeholder="Choose a Workspace…"
                  items={workspaceOptionsForAgent.map((ws) => ({
                    id: ws.id,
                    label: workspaceLabelFor(ws.id, workspaceLabels),
                  }))}
                  selectedKey={agentWorkspaceAvailable ? agentWorkspaceId : null}
                  onSelectionChange={(key) => {
                    const next = String(key ?? '');
                    setAgentWorkspaceId(next);
                    setAgentThreadId('');
                    setAgentTargetRef('');
                  }}
                  isDisabled={
                    busy ||
                    disconnected ||
                    Boolean(uncertainError) ||
                    workspaceOptionsForAgent.length === 0
                  }
                />
                {agentWorkspaceAvailable ? (
                  threadsQuery.isLoading ? (
                    <Skeleton lines={2} />
                  ) : threadsQuery.isError ? (
                    <InlineAlert
                      message="Couldn't load Threads for this Workspace."
                      onRetry={() => void threadsQuery.refetch()}
                    />
                  ) : (
                    <>
                      {originalThreadMissing ? (
                        <InlineAlert
                          variant="notice"
                          message="The current Thread is no longer available here. Choose another Thread below before saving."
                        />
                      ) : null}
                      {threads.length === 0 ? (
                        <p className="text-xs text-fg-muted">
                          No active Threads exist in this Workspace yet. Start a Thread first, then
                          bind a channel to it.
                        </p>
                      ) : (
                        <Picker
                          label="Thread"
                          placeholder="Choose a Thread…"
                          items={threads.map((item) => ({
                            id: item.id,
                            label: threadLabels.get(item.id) ?? item.id,
                          }))}
                          selectedKey={threadSelectionValid ? agentThreadId : null}
                          onSelectionChange={(key) => {
                            setAgentThreadId(String(key ?? ''));
                            setAgentTargetRef('');
                          }}
                          isDisabled={busy || disconnected || Boolean(uncertainError)}
                        />
                      )}
                    </>
                  )
                ) : null}
                {threadSelectionValid ? (
                  targetsQuery.isLoading ? (
                    <Skeleton lines={2} />
                  ) : targetsQuery.isError ? (
                    <InlineAlert
                      message="Couldn't load available agents for this Thread."
                      onRetry={() => void targetsQuery.refetch()}
                    />
                  ) : (
                    <>
                      {originalTargetMissing ? (
                        <InlineAlert
                          variant="notice"
                          message="The current agent is no longer available in this Thread. Choose another agent below before saving."
                        />
                      ) : null}
                      {targets.length === 0 ? (
                        <p className="text-xs text-fg-muted">
                          No agent in this Thread can answer directly through a channel.
                        </p>
                      ) : (
                        <Picker
                          label="Agent"
                          placeholder="Choose an agent…"
                          items={targets.map((item) => ({
                            id: item.targetRef,
                            label: targetLabels.get(item.targetRef) ?? item.label,
                          }))}
                          selectedKey={targetSelectionValid ? agentTargetRef : null}
                          onSelectionChange={(key) => setAgentTargetRef(String(key ?? ''))}
                          isDisabled={busy || disconnected || Boolean(uncertainError)}
                        />
                      )}
                    </>
                  )
                ) : null}
              </div>
            )}
          </>
        ) : null}

        {uncertainError ? (
          <InlineAlert
            variant="notice"
            message={uncertainError}
            action={
              <Button
                variant="secondary"
                size="sm"
                isDisabled={checkingList || disconnected}
                onPress={() => void onCheckCurrentList()}
              >
                {checkingList ? 'Checking…' : 'Check current list'}
              </Button>
            }
          />
        ) : error ? (
          <InlineAlert message={error} />
        ) : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy || checkingList} onPress={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" isDisabled={!canSubmit} onPress={() => void handleSubmit()}>
            {busy ? 'Saving…' : submitLabel}
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

export type ConnectionDialogMode =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly connection: ChannelConnectionRecord };

/** Dialog for adding a new connection (strictly from Core-permitted owners & programs) or editing it. */
export function ConnectionFormDialog({
  mode,
  programs,
  connectionOwners,
  workspaceLabels,
  disconnected,
  busy,
  checkingList,
  error,
  uncertainError,
  onCheckCurrentList,
  onCancel,
  onSubmitAdd,
  onSubmitEdit,
}: {
  readonly mode: ConnectionDialogMode;
  readonly programs: readonly ChannelProgramRecord[];
  readonly connectionOwners: readonly ChannelConnectionOwner[];
  readonly workspaceLabels: ReadonlyMap<string, string>;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly checkingList: boolean;
  readonly error: string | null;
  readonly uncertainError: string | null;
  readonly onCheckCurrentList: () => Promise<void>;
  readonly onCancel: () => void;
  readonly onSubmitAdd: (input: {
    readonly name: string;
    readonly owner: ChannelConnectionOwner;
    readonly program: string;
  }) => Promise<void>;
  readonly onSubmitEdit: (input: {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
  }) => Promise<void>;
}) {
  const initial = mode.kind === 'edit' ? mode.connection : null;
  const connectablePrograms = programs.filter((item) => !programRequiresVaultSetup(item));
  const unavailablePrograms = programs.filter((item) => programRequiresVaultSetup(item));

  const userOwner = connectionOwners.find(
    (item): item is Extract<ChannelConnectionOwner, { kind: 'user' }> => item.kind === 'user'
  );
  const workspaceOwners = connectionOwners.filter(
    (item): item is Extract<ChannelConnectionOwner, { kind: 'workspace' }> =>
      item.kind === 'workspace'
  );
  const hasServerOwner = connectionOwners.some((item) => item.kind === 'server');

  const initialOwnerKind: 'user' | 'workspace' | 'server' | '' = userOwner
    ? 'user'
    : workspaceOwners.length > 0
      ? 'workspace'
      : hasServerOwner
        ? 'server'
        : '';

  const [name, setName] = useState(initial?.name ?? '');
  const [programId, setProgramId] = useState(
    initial?.program ?? (connectablePrograms.length === 1 ? connectablePrograms[0]!.id : '')
  );
  const [ownerKind, setOwnerKind] = useState<'user' | 'workspace' | 'server' | ''>(
    initialOwnerKind
  );
  const [ownerWorkspaceId, setOwnerWorkspaceId] = useState(
    workspaceOwners.length === 1 ? workspaceOwners[0]!.id : ''
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);

  const trimmedName = name.trim();
  const resolvedOwner: ChannelConnectionOwner | null =
    ownerKind === 'user'
      ? (userOwner ?? null)
      : ownerKind === 'server'
        ? hasServerOwner
          ? { kind: 'server' }
          : null
        : ownerKind === 'workspace'
          ? (workspaceOwners.find((item) => item.id === ownerWorkspaceId) ?? null)
          : null;

  const programValid =
    mode.kind === 'edit' || connectablePrograms.some((item) => item.id === programId);
  const ownerReady = mode.kind === 'edit' || resolvedOwner !== null;
  const canSubmit =
    !busy &&
    !disconnected &&
    !uncertainError &&
    trimmedName.length > 0 &&
    programValid &&
    ownerReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'edit') {
      await onSubmitEdit({ id: mode.connection.id, name: trimmedName, enabled });
      return;
    }
    if (!resolvedOwner) return;
    await onSubmitAdd({ name: trimmedName, owner: resolvedOwner, program: programId });
  }

  return (
    <Modal
      isOpen
      size="M"
      onOpenChange={(open) => {
        if (!open && !busy && !checkingList) onCancel();
      }}
    >
      <Dialog title={mode.kind === 'add' ? 'Add connection' : 'Edit connection'} closeLabel="Close">
        {disconnected ? (
          <InlineAlert
            variant="notice"
            message="Disconnected. Changes are disabled until you reconnect."
          />
        ) : null}

        {mode.kind === 'add' ? (
          <p className="text-xs text-fg-muted">
            Whoever runs this program can write messages in the name of each person who confirms a
            channel on it, and can read every message sent through it.
          </p>
        ) : null}

        <TextField
          label="Name"
          value={name}
          onChange={setName}
          placeholder="Team bot or personal bridge"
          isDisabled={busy || disconnected || Boolean(uncertainError)}
        />

        {mode.kind === 'add' ? (
          <>
            {connectablePrograms.length === 0 ? (
              <InlineAlert
                variant="notice"
                message="No connection program can be added here right now."
              />
            ) : (
              <Picker
                label="Program"
                placeholder="Choose a program…"
                items={connectablePrograms.map((item) => ({
                  id: item.id,
                  label: item.name,
                }))}
                selectedKey={programValid && programId ? programId : null}
                onSelectionChange={(key) => setProgramId(String(key ?? ''))}
                isDisabled={busy || disconnected || Boolean(uncertainError)}
              />
            )}

            {unavailablePrograms.length > 0 ? (
              <p className="text-xs text-fg-muted">
                {unavailablePrograms.map((item) => item.name).join(', ')} require credentials stored
                in the Vault and cannot be connected from this page yet.
              </p>
            ) : null}

            {connectionOwners.length === 0 ? (
              <InlineAlert
                variant="notice"
                message="Your account does not currently have permission to add a connection."
              />
            ) : (
              <RadioGroup
                label="Who owns this connection"
                value={ownerKind}
                onChange={(value) => {
                  const next =
                    value === 'server' ? 'server' : value === 'workspace' ? 'workspace' : 'user';
                  setOwnerKind(next);
                }}
                isDisabled={busy || disconnected || Boolean(uncertainError)}
                items={[
                  ...(userOwner
                    ? [
                        {
                          id: 'user',
                          label: 'Personal (only you)',
                          content: (
                            <>
                              <span className="font-bold text-fg-strong">Personal (only you)</span>
                              <span className="text-xs text-fg-muted">
                                Only you can open channels on this connection.
                              </span>
                            </>
                          ),
                        },
                      ]
                    : []),
                  ...(workspaceOwners.length > 0
                    ? [
                        {
                          id: 'workspace',
                          label: 'Workspace',
                          content: (
                            <>
                              <span className="font-bold text-fg-strong">Workspace</span>
                              <span className="text-xs text-fg-muted">
                                Shared inside one Workspace. Can only reach shared Threads there.
                              </span>
                            </>
                          ),
                        },
                      ]
                    : []),
                  ...(hasServerOwner
                    ? [
                        {
                          id: 'server',
                          label: 'Server',
                          content: (
                            <>
                              <span className="font-bold text-fg-strong">Server</span>
                              <span className="text-xs text-fg-muted">
                                Available to members across this server.
                              </span>
                            </>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            )}

            {ownerKind === 'workspace' && workspaceOwners.length > 0 ? (
              <Picker
                label="Workspace"
                placeholder="Choose a Workspace…"
                items={workspaceOwners.map((ws) => ({
                  id: ws.id,
                  label: workspaceLabelFor(ws.id, workspaceLabels),
                }))}
                selectedKey={
                  workspaceOwners.some((ws) => ws.id === ownerWorkspaceId) ? ownerWorkspaceId : null
                }
                onSelectionChange={(key) => setOwnerWorkspaceId(String(key ?? ''))}
                isDisabled={busy || disconnected || Boolean(uncertainError)}
              />
            ) : null}
          </>
        ) : (
          <Switch
            isSelected={enabled}
            onChange={setEnabled}
            isDisabled={busy || disconnected || Boolean(uncertainError)}
          >
            Connection enabled
          </Switch>
        )}

        {uncertainError ? (
          <InlineAlert
            variant="notice"
            message={uncertainError}
            action={
              <Button
                variant="secondary"
                size="sm"
                isDisabled={checkingList || disconnected}
                onPress={() => void onCheckCurrentList()}
              >
                {checkingList ? 'Checking…' : 'Check current list'}
              </Button>
            }
          />
        ) : error ? (
          <InlineAlert message={error} />
        ) : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy || checkingList} onPress={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" isDisabled={!canSubmit} onPress={() => void handleSubmit()}>
            {busy ? 'Saving…' : mode.kind === 'add' ? 'Add connection' : 'Save changes'}
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

export type ConfirmChannelDangerAction =
  | {
      readonly kind: 'close-channel';
      readonly channel: ChannelRecord;
      readonly connectionLabel: string;
      readonly insideLabel: string;
      readonly outsideLabel: string;
    }
  | {
      readonly kind: 'remove-connection';
      readonly connection: ChannelConnectionRecord;
      readonly connectionLabel: string;
      readonly affectedChannelCount: number;
    }
  | {
      readonly kind: 'rotate-key';
      readonly connection: ChannelConnectionRecord;
      readonly connectionLabel: string;
    }
  | {
      readonly kind: 'declare-account';
      readonly connection: ChannelConnectionRecord;
      readonly connectionLabel: string;
    };

/** Explicit confirmation dialog for ending or resetting channels and connections. */
export function ConfirmDangerDialog({
  action,
  disconnected,
  busy,
  checkingList,
  error,
  uncertainError,
  onCheckCurrentList,
  onCancel,
  onConfirm,
}: {
  readonly action: ConfirmChannelDangerAction;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly checkingList: boolean;
  readonly error: string | null;
  readonly uncertainError: string | null;
  readonly onCheckCurrentList: () => Promise<void>;
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void>;
}) {
  const destructive = action.kind === 'close-channel' || action.kind === 'remove-connection';
  const title =
    action.kind === 'close-channel'
      ? 'Close channel?'
      : action.kind === 'remove-connection'
        ? 'Remove connection?'
        : action.kind === 'rotate-key'
          ? 'Replace connection key?'
          : 'Confirm account change?';

  const confirmLabel =
    action.kind === 'close-channel'
      ? 'Close channel'
      : action.kind === 'remove-connection'
        ? 'Remove connection'
        : action.kind === 'rotate-key'
          ? 'Replace key'
          : 'Confirm account change';

  return (
    <Modal
      isOpen
      size="S"
      onOpenChange={(open) => {
        if (!open && !busy && !checkingList) onCancel();
      }}
    >
      <Dialog title={title} closeLabel="Close">
        {disconnected ? (
          <InlineAlert
            variant="notice"
            message="Disconnected. Changes are disabled until you reconnect."
          />
        ) : null}

        {action.kind === 'close-channel' ? (
          <>
            <p>
              Closing this channel ends it immediately and revokes its access. You will need to open
              and confirm a new channel to reconnect.
            </p>
            <dl className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken p-3 text-xs text-fg-muted">
              <div>
                <dt className="font-bold text-fg">Connection</dt>
                <dd className="break-words">{action.connectionLabel}</dd>
              </div>
              <div>
                <dt className="font-bold text-fg">Inside OpenKit</dt>
                <dd className="break-words">{action.insideLabel}</dd>
              </div>
              <div>
                <dt className="font-bold text-fg">Outside place</dt>
                <dd className="break-words">{action.outsideLabel}</dd>
              </div>
            </dl>
          </>
        ) : action.kind === 'remove-connection' ? (
          <>
            <p>
              Removing <strong>{action.connectionLabel}</strong> disconnects it and closes every
              channel that uses it.
            </p>
            {action.affectedChannelCount > 0 ? (
              <p className="text-xs text-fg-muted">
                {action.affectedChannelCount === 1
                  ? '1 of your channels currently uses this connection and will close.'
                  : `${action.affectedChannelCount} of your channels currently use this connection and will close.`}
              </p>
            ) : null}
          </>
        ) : action.kind === 'rotate-key' ? (
          <p>
            Replacing the key for <strong>{action.connectionLabel}</strong> invalidates the previous
            key, ends its active session immediately, and shows a new key once for you to supply to
            your program. Existing channel confirmations stay in place and do not move accounts.
          </p>
        ) : (
          <p>
            When <strong>{action.connectionLabel}</strong> speaks through another account than
            before — or names an account for the first time — every channel on this connection stops
            until its owner confirms their outside account again.
          </p>
        )}

        {uncertainError ? (
          <InlineAlert
            variant="notice"
            message={uncertainError}
            action={
              <Button
                variant="secondary"
                size="sm"
                isDisabled={checkingList || disconnected}
                onPress={() => void onCheckCurrentList()}
              >
                {checkingList ? 'Checking…' : 'Check current list'}
              </Button>
            }
          />
        ) : error ? (
          <InlineAlert message={error} />
        ) : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy || checkingList} onPress={onCancel}>
            Cancel
          </Button>
          <Button
            variant={destructive ? 'negative' : 'primary'}
            isDisabled={busy || disconnected || Boolean(uncertainError)}
            onPress={() => void onConfirm()}
          >
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}
