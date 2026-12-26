import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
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
import {
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelOneTimeSecret,
  type ChannelProgramRecord,
  type ChannelRecord,
  type ChannelWorkspaceOption,
  formatConnectionOwner,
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
            Store this key for <strong>{secret.connectionName}</strong> securely. Once you close
            this window, you cannot view it again.
          </p>
        ) : (
          <p>
            Send this code from your outside account on <strong>{secret.connectionName}</strong>{' '}
            within 10 minutes, then select Refresh to confirm the account. Once you close this
            window, this code is not shown again.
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
          <Button slot="close">Done</Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

export type ChannelDialogMode =
  | { readonly kind: 'open' }
  | { readonly kind: 'change-inside'; readonly channel: ChannelRecord }
  | { readonly kind: 'change-outside'; readonly channel: ChannelRecord };

/** Dialog for opening a Channel or changing its inside or outside end. */
export function ChannelFormDialog({
  mode,
  connections,
  programs,
  workspaces,
  callerUserId,
  busy,
  error,
  onCancel,
  onSubmitOpen,
  onSubmitInside,
  onSubmitOutside,
}: {
  readonly mode: ChannelDialogMode;
  readonly connections: readonly ChannelConnectionRecord[];
  readonly programs: readonly ChannelProgramRecord[];
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly callerUserId?: string | undefined;
  readonly busy: boolean;
  readonly error: string | null;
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
  const enabledConnections = connections.filter((item) => item.enabled);
  const baseConnections = enabledConnections.length > 0 ? enabledConnections : [...connections];
  const selectableConnections =
    mode.kind === 'change-outside'
      ? baseConnections.filter((item) => {
          const prog = programs.find((p) => p.id === item.program);
          if (mode.channel.inside.kind === 'agent') {
            if (prog && !prog.input) return false;
            if (
              item.owner.kind === 'workspace' &&
              item.owner.id !== mode.channel.inside.workspace
            ) {
              return false;
            }
          } else if (item.owner.kind === 'workspace') {
            const scoped = mode.channel.inside.workspaces;
            if (!scoped || scoped.length !== 1 || scoped[0] !== item.owner.id) {
              return false;
            }
          }
          return true;
        })
      : baseConnections;

  const initialConnectionId =
    initialChannel && selectableConnections.some((item) => item.id === initialChannel.connection)
      ? initialChannel.connection
      : (selectableConnections[0]?.id ?? '');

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
      : workspaces[0]
        ? [workspaces[0].id]
        : []
  );
  const [agentWorkspaceId, setAgentWorkspaceId] = useState<string>(
    initialChannel?.inside.kind === 'agent'
      ? initialChannel.inside.workspace
      : (workspaces[0]?.id ?? '')
  );
  const [agentThreadId, setAgentThreadId] = useState<string>(
    initialChannel?.inside.kind === 'agent' ? initialChannel.inside.thread : ''
  );
  const [agentTargetRef, setAgentTargetRef] = useState<string>(
    initialChannel?.inside.kind === 'agent' ? initialChannel.inside.target : ''
  );

  const selectedConnection = connections.find((item) => item.id === connectionId);
  const selectedProgram = selectedConnection
    ? programs.find((item) => item.id === selectedConnection.program)
    : undefined;
  const isSendOnlyProgram = selectedProgram ? !selectedProgram.input : false;
  const showsOutside = mode.kind === 'open' || mode.kind === 'change-outside';
  const showsInside = mode.kind === 'open' || mode.kind === 'change-inside';
  const workspaceScopedConnectionId =
    selectedConnection?.owner.kind === 'workspace' ? selectedConnection.owner.id : null;

  useEffect(() => {
    if (isSendOnlyProgram && insideKind === 'agent') {
      setInsideKind('inbox');
    }
  }, [isSendOnlyProgram, insideKind]);

  useEffect(() => {
    if (!workspaceScopedConnectionId) return;
    setInboxAllWorkspaces(false);
    setSelectedWorkspaceIds([workspaceScopedConnectionId]);
    setAgentWorkspaceId(workspaceScopedConnectionId);
  }, [workspaceScopedConnectionId]);

  const threadsQuery = useQuery({
    queryKey: ['account', 'channels', 'picker-threads', agentWorkspaceId],
    enabled: showsInside && insideKind === 'agent' && agentWorkspaceId.length > 0,
    queryFn: ({ signal }) =>
      client.operations['thread.list']({ workspaceId: agentWorkspaceId }, { signal }),
    retry: false,
  });

  const threads = (threadsQuery.data?.items ?? []).filter(
    (item) =>
      item.status === 'active' && (!workspaceScopedConnectionId || item.visibility !== 'private')
  );

  useEffect(() => {
    if (!showsInside || insideKind !== 'agent' || !threadsQuery.isSuccess) return;
    if (threads.length === 0) {
      if (agentThreadId !== '') {
        setAgentThreadId('');
        setAgentTargetRef('');
      }
      return;
    }
    if (!threads.some((item) => item.id === agentThreadId)) {
      setAgentThreadId(threads[0]!.id);
    }
  }, [showsInside, insideKind, threadsQuery.isSuccess, threads, agentThreadId]);

  const targetsQuery = useQuery({
    queryKey: ['account', 'channels', 'picker-targets', agentWorkspaceId, agentThreadId],
    enabled:
      showsInside &&
      insideKind === 'agent' &&
      agentWorkspaceId.length > 0 &&
      agentThreadId.length > 0,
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

  useEffect(() => {
    if (!showsInside || insideKind !== 'agent' || !targetsQuery.isSuccess) return;
    if (targets.length === 0) {
      if (agentTargetRef !== '') setAgentTargetRef('');
      return;
    }
    if (!targets.some((item) => item.targetRef === agentTargetRef)) {
      setAgentTargetRef(targets[0]!.targetRef);
    }
  }, [showsInside, insideKind, targetsQuery.isSuccess, targets, agentTargetRef]);

  function toggleWorkspace(id: string) {
    setSelectedWorkspaceIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );
  }

  function buildInside(): ChannelInsideTarget | null {
    if (insideKind === 'inbox') {
      if (workspaceScopedConnectionId) {
        return { kind: 'inbox', workspaces: [workspaceScopedConnectionId] };
      }
      if (inboxAllWorkspaces) {
        return { kind: 'inbox', workspaces: null };
      }
      return selectedWorkspaceIds.length > 0
        ? { kind: 'inbox', workspaces: selectedWorkspaceIds }
        : null;
    }
    if (
      !agentWorkspaceId ||
      !agentThreadId ||
      !agentTargetRef ||
      !threads.some((item) => item.id === agentThreadId) ||
      !targets.some((item) => item.targetRef === agentTargetRef)
    ) {
      return null;
    }
    return {
      kind: 'agent',
      workspace: agentWorkspaceId,
      thread: agentThreadId,
      target: agentTargetRef,
    };
  }

  const trimmedPlace = place.trim();
  const outsideReady =
    !showsOutside || (connectionId.length > 0 && (!isSendOnlyProgram || trimmedPlace.length > 0));
  const builtInside = showsInside ? buildInside() : null;
  const insideReady = !showsInside || builtInside !== null;
  const canSubmit = !busy && outsideReady && insideReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'open' && builtInside) {
      await onSubmitOpen({
        connection: connectionId,
        inside: builtInside,
        ...(isSendOnlyProgram ? { place: trimmedPlace } : {}),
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
        isSendOnlyProgram ? trimmedPlace : undefined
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

  const workspaceOptionsForAgent = workspaceScopedConnectionId
    ? workspaces.filter((item) => item.id === workspaceScopedConnectionId)
    : workspaces;

  return (
    <Modal
      isOpen
      size="M"
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <Dialog title={title} closeLabel="Close">
        {showsOutside ? (
          <>
            <Picker
              label="Connection"
              items={selectableConnections.map((item) => {
                const prog = programs.find((p) => p.id === item.program);
                return {
                  id: item.id,
                  label: `${item.name} · ${prog?.name ?? item.program} · ${formatConnectionOwner(item.owner, workspaces, callerUserId)}`,
                };
              })}
              selectedKey={connectionId || null}
              onSelectionChange={(key) => setConnectionId(String(key ?? ''))}
              isDisabled={busy}
            />
            {isSendOnlyProgram ? (
              <TextField
                label="Destination address"
                value={place}
                onChange={setPlace}
                placeholder="name@example.com"
                description="OpenKit sends a one-time confirmation code to this address."
                isDisabled={busy}
              />
            ) : (
              <p className="text-xs text-fg-muted">
                OpenKit will show a one-time confirmation code for you to send from your outside
                place.
              </p>
            )}
            {mode.kind === 'change-outside' ? (
              <p className="text-xs text-fg-muted">
                Changing the outside end replaces this channel&apos;s access and requires fresh
                confirmation before messages resume.
              </p>
            ) : null}
          </>
        ) : null}

        {showsInside ? (
          <>
            <RadioGroup
              label="What this channel connects to"
              value={insideKind}
              onChange={(value) => setInsideKind(value === 'agent' ? 'agent' : 'inbox')}
              isDisabled={busy}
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
                ...(!isSendOnlyProgram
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
                  <strong>
                    {workspaces.find((w) => w.id === workspaceScopedConnectionId)?.name ??
                      'its Workspace'}
                  </strong>
                  .
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  <RadioGroup
                    label="Workspaces included"
                    value={inboxAllWorkspaces ? 'all' : 'selected'}
                    onChange={(value) => setInboxAllWorkspaces(value === 'all')}
                    isDisabled={busy}
                    items={[
                      { id: 'all', label: 'All my Workspaces' },
                      { id: 'selected', label: 'Selected Workspaces only' },
                    ]}
                  />
                  {!inboxAllWorkspaces ? (
                    workspaces.length === 0 ? (
                      <p className="text-xs text-fg-muted">No Workspaces are available yet.</p>
                    ) : (
                      <div className="flex flex-col gap-1.5 pl-1">
                        {workspaces.map((ws) => (
                          <Switch
                            key={ws.id}
                            isSelected={selectedWorkspaceIds.includes(ws.id)}
                            onChange={() => toggleWorkspace(ws.id)}
                            isDisabled={busy}
                          >
                            {ws.name}
                          </Switch>
                        ))}
                      </div>
                    )
                  ) : null}
                </div>
              )
            ) : (
              <div className="flex flex-col gap-3">
                <Picker
                  label="Workspace"
                  items={workspaceOptionsForAgent.map((ws) => ({ id: ws.id, label: ws.name }))}
                  selectedKey={agentWorkspaceId || null}
                  onSelectionChange={(key) => {
                    const next = String(key ?? '');
                    setAgentWorkspaceId(next);
                    setAgentThreadId('');
                    setAgentTargetRef('');
                  }}
                  isDisabled={busy || workspaceOptionsForAgent.length === 0}
                />
                {threadsQuery.isLoading ? (
                  <Skeleton lines={2} />
                ) : threadsQuery.isError ? (
                  <InlineAlert message="Couldn't load Threads for this Workspace." />
                ) : threads.length === 0 ? (
                  <p className="text-xs text-fg-muted">
                    No active Threads exist in this Workspace yet. Start a Thread first, then bind a
                    channel to it.
                  </p>
                ) : (
                  <Picker
                    label="Thread"
                    items={threads.map((item) => ({
                      id: item.id,
                      label: item.name || 'Untitled Thread',
                    }))}
                    selectedKey={agentThreadId || null}
                    onSelectionChange={(key) => {
                      setAgentThreadId(String(key ?? ''));
                      setAgentTargetRef('');
                    }}
                    isDisabled={busy}
                  />
                )}
                {agentThreadId ? (
                  targetsQuery.isLoading ? (
                    <Skeleton lines={2} />
                  ) : targetsQuery.isError ? (
                    <InlineAlert message="Couldn't load available agents for this Thread." />
                  ) : targets.length === 0 ? (
                    <p className="text-xs text-fg-muted">
                      No agent in this Thread can answer directly through a channel.
                    </p>
                  ) : (
                    <Picker
                      label="Agent"
                      items={targets.map((item) => ({ id: item.targetRef, label: item.label }))}
                      selectedKey={agentTargetRef || null}
                      onSelectionChange={(key) => setAgentTargetRef(String(key ?? ''))}
                      isDisabled={busy}
                    />
                  )
                ) : null}
              </div>
            )}
          </>
        ) : null}

        {error ? <InlineAlert message={error} /> : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy} onPress={onCancel}>
            Cancel
          </Button>
          <Button isDisabled={!canSubmit} onPress={() => void handleSubmit()}>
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

/** Dialog for adding a new connection or updating its name and enabled switch. */
export function ConnectionFormDialog({
  mode,
  programs,
  workspaces,
  callerUserId,
  canManageServer,
  busy,
  error,
  onCancel,
  onSubmitAdd,
  onSubmitEdit,
}: {
  readonly mode: ConnectionDialogMode;
  readonly programs: readonly ChannelProgramRecord[];
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly callerUserId: string;
  readonly canManageServer: boolean;
  readonly busy: boolean;
  readonly error: string | null;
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
  const [name, setName] = useState(initial?.name ?? '');
  const [programId, setProgramId] = useState(initial?.program ?? programs[0]?.id ?? '');
  const [ownerKind, setOwnerKind] = useState<'user' | 'workspace' | 'server'>('user');
  const [ownerWorkspaceId, setOwnerWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);

  const trimmedName = name.trim();
  const ownerReady =
    mode.kind === 'edit' ||
    ownerKind === 'user' ||
    (ownerKind === 'server' && canManageServer) ||
    (ownerKind === 'workspace' && ownerWorkspaceId.length > 0);
  const canSubmit =
    !busy && trimmedName.length > 0 && (mode.kind === 'edit' || programId.length > 0) && ownerReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'edit') {
      await onSubmitEdit({ id: mode.connection.id, name: trimmedName, enabled });
      return;
    }
    const owner: ChannelConnectionOwner =
      ownerKind === 'server'
        ? { kind: 'server' }
        : ownerKind === 'workspace'
          ? { kind: 'workspace', id: ownerWorkspaceId }
          : { kind: 'user', id: callerUserId };
    await onSubmitAdd({ name: trimmedName, owner, program: programId });
  }

  return (
    <Modal
      isOpen
      size="M"
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <Dialog title={mode.kind === 'add' ? 'Add connection' : 'Edit connection'} closeLabel="Close">
        <TextField
          label="Name"
          value={name}
          onChange={setName}
          placeholder="Team bot or personal bridge"
          isDisabled={busy}
        />
        {mode.kind === 'add' ? (
          <>
            <Picker
              label="Program"
              items={programs.map((item) => ({
                id: item.id,
                label: item.input ? `${item.name} (two-way)` : `${item.name} (send only)`,
              }))}
              selectedKey={programId || null}
              onSelectionChange={(key) => setProgramId(String(key ?? ''))}
              isDisabled={busy}
            />
            <RadioGroup
              label="Who owns this connection"
              value={ownerKind}
              onChange={(value) =>
                setOwnerKind(
                  value === 'server' ? 'server' : value === 'workspace' ? 'workspace' : 'user'
                )
              }
              isDisabled={busy}
              items={[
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
                ...(workspaces.length > 0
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
                ...(canManageServer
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
            {ownerKind === 'workspace' ? (
              <Picker
                label="Workspace"
                items={workspaces.map((ws) => ({ id: ws.id, label: ws.name }))}
                selectedKey={ownerWorkspaceId || null}
                onSelectionChange={(key) => setOwnerWorkspaceId(String(key ?? ''))}
                isDisabled={busy}
              />
            ) : null}
          </>
        ) : (
          <Switch isSelected={enabled} onChange={setEnabled} isDisabled={busy}>
            Connection enabled
          </Switch>
        )}

        {error ? <InlineAlert message={error} /> : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy} onPress={onCancel}>
            Cancel
          </Button>
          <Button isDisabled={!canSubmit} onPress={() => void handleSubmit()}>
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
      readonly connectionName: string;
    }
  | {
      readonly kind: 'remove-connection';
      readonly connection: ChannelConnectionRecord;
      readonly affectedChannelCount: number;
    }
  | { readonly kind: 'rotate-key'; readonly connection: ChannelConnectionRecord }
  | { readonly kind: 'declare-account'; readonly connection: ChannelConnectionRecord };

/** Explicit confirmation dialog for ending or resetting channels and connections. */
export function ConfirmDangerDialog({
  action,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  readonly action: ConfirmChannelDangerAction;
  readonly busy: boolean;
  readonly error: string | null;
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
        if (!open && !busy) onCancel();
      }}
    >
      <Dialog title={title} closeLabel="Close">
        {action.kind === 'close-channel' ? (
          <p>
            Closing your channel on <strong>{action.connectionName}</strong> ends it immediately and
            revokes its access. You will need to open and confirm a new channel to reconnect.
          </p>
        ) : action.kind === 'remove-connection' ? (
          <>
            <p>
              Removing <strong>{action.connection.name}</strong> disconnects it and closes every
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
            Replacing the key for <strong>{action.connection.name}</strong> stops the current key
            immediately and shows a new key once.
          </p>
        ) : (
          <p>
            Declaring an account change for <strong>{action.connection.name}</strong> pauses all
            channels on this connection until each owner confirms their outside account again.
          </p>
        )}

        {error ? <InlineAlert message={error} /> : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={busy} onPress={onCancel}>
            Cancel
          </Button>
          <Button
            variant={destructive ? 'negative' : 'primary'}
            isDisabled={busy}
            onPress={() => void onConfirm()}
          >
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}
