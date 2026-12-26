import { useState } from 'react';
import {
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Picker,
  RadioGroup,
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
  formatConnectionDirection,
  formatConnectionOwner,
  type OutsideEndDisplay,
  programRequiresVaultSetup,
  resolveDistinctLabels,
  shortIdentifier,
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

export type ChannelDialogState =
  | { readonly kind: 'open' }
  | {
      readonly kind: 'change-inside';
      readonly channelId: string;
      readonly openedConnectionId: string;
    }
  | {
      readonly kind: 'change-outside';
      readonly channelId: string;
      readonly openedConnectionId: string;
      readonly openedInsideKey: string;
    };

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

/**
 * Dialog for opening an inbox Channel or changing its inbox scope or outside end.
 * Reconciles live against the latest observed list so deleted or moved targets cannot be submitted.
 */
export function ChannelFormDialog({
  mode,
  liveChannel,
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
  pendingCheckError,
  onCheckCurrentList,
  onCancel,
  onSubmitOpen,
  onSubmitInside,
  onSubmitOutside,
}: {
  readonly mode: ChannelDialogState;
  readonly liveChannel: ChannelRecord | null;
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
  readonly pendingCheckError: string | null;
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
    place?: string,
    explicitChoice?: boolean
  ) => Promise<void>;
}) {
  const showsOutside = mode.kind === 'open' || mode.kind === 'change-outside';
  const showsInside = mode.kind === 'open' || mode.kind === 'change-inside';

  const readyConnections = connections.filter(
    (item) => item.enabled && item.ready && item.input !== null
  );
  const selectableConnections =
    mode.kind === 'change-outside'
      ? liveChannel
        ? readyConnections.filter((item) =>
            isConnectionCompatibleForOutside(item, liveChannel.inside)
          )
        : []
      : readyConnections;

  const initialConnectionId =
    mode.kind === 'change-inside'
      ? (liveChannel?.connection ?? mode.openedConnectionId)
      : mode.kind === 'change-outside'
        ? liveChannel && selectableConnections.some((item) => item.id === liveChannel.connection)
          ? liveChannel.connection
          : ''
        : selectableConnections.length === 1
          ? selectableConnections[0]!.id
          : '';

  const [connectionId, setConnectionId] = useState<string>(initialConnectionId);
  const [userSelectedConnection, setUserSelectedConnection] = useState<boolean>(false);
  const [place, setPlace] = useState<string>('');
  const [inboxAllWorkspaces, setInboxAllWorkspaces] = useState<boolean>(
    liveChannel?.inside.kind === 'inbox' ? liveChannel.inside.workspaces === null : true
  );
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<string[]>(
    liveChannel?.inside.kind === 'inbox' && liveChannel.inside.workspaces
      ? [...liveChannel.inside.workspaces]
      : []
  );
  // If an existing stored Channel points to an agent, require an explicit choice before switching to inbox.
  const [explicitInboxChoice, setExplicitInboxChoice] = useState<boolean>(
    mode.kind === 'open' || liveChannel?.inside.kind === 'inbox'
  );

  const channelGone = mode.kind !== 'open' && liveChannel === null;
  const insideConnectionMoved =
    mode.kind === 'change-inside' &&
    liveChannel !== null &&
    liveChannel.connection !== mode.openedConnectionId;
  const outsideConnectionMoved =
    mode.kind === 'change-outside' &&
    liveChannel !== null &&
    liveChannel.connection !== mode.openedConnectionId;
  const outsideInsideChanged =
    mode.kind === 'change-outside' &&
    liveChannel !== null &&
    JSON.stringify(liveChannel.inside) !== mode.openedInsideKey;
  const outsideRequiresFreshChoice = outsideConnectionMoved && !userSelectedConnection;

  const effectiveConnectionId = outsideRequiresFreshChoice ? '' : connectionId;

  // Inside edits always stay bound to the Channel's actual connection, even if disabled.
  const selectedConnection =
    mode.kind === 'change-inside'
      ? liveChannel
        ? connections.find((item) => item.id === liveChannel.connection)
        : undefined
      : connections.find((item) => item.id === effectiveConnectionId);

  const selectedConnectionNoLongerReady =
    showsOutside &&
    effectiveConnectionId.length > 0 &&
    !selectableConnections.some((item) => item.id === effectiveConnectionId);

  const isSendOnlyConnection = selectedConnection?.input === false;
  const workspaceScopedConnectionId =
    selectedConnection?.owner.kind === 'workspace' ? selectedConnection.owner.id : null;

  const availableWorkspaceIdSet = new Set(workspaces.map((item) => item.id));
  const missingSelectedWorkspaces = selectedWorkspaceIds.filter(
    (id) => !availableWorkspaceIdSet.has(id)
  );

  const connectionPickerLabels = resolveDistinctLabels(
    selectableConnections,
    (item) => item.id,
    (item) => {
      const prog = programs.find((p) => p.id === item.program);
      const display = connectionLabels.get(item.id) ?? item.name;
      const alreadyQualified = display !== item.name;
      return alreadyQualified
        ? `${display} · ${formatConnectionDirection(item.input)}`
        : `${display} · ${prog?.name ?? item.program} · ${formatConnectionDirection(item.input)} · ${formatConnectionOwner(item.owner, workspaceLabels, callerUserId)}`;
    },
    (item, stage) => {
      const display = connectionLabels.get(item.id) ?? item.name;
      const dir = formatConnectionDirection(item.input);
      if (stage === 1) return `${display} · ${dir} (${shortIdentifier(item.id, 6)})`;
      if (stage === 2) return `${display} · ${dir} (${shortIdentifier(item.id, 12)})`;
      return `${display} · ${dir} [${item.id}]`;
    }
  );

  function handleConnectionSelect(nextId: string) {
    setConnectionId(nextId);
    setUserSelectedConnection(nextId.length > 0);
    const nextConn = connections.find((item) => item.id === nextId);
    if (!nextConn) return;
    if (mode.kind === 'open' && nextConn.owner.kind === 'workspace') {
      setInboxAllWorkspaces(false);
      setSelectedWorkspaceIds([nextConn.owner.id]);
    }
  }

  function toggleWorkspace(id: string) {
    setExplicitInboxChoice(true);
    setSelectedWorkspaceIds((current) => {
      const cleaned = current.filter((item) => availableWorkspaceIdSet.has(item));
      return cleaned.includes(id) ? cleaned.filter((item) => item !== id) : [...cleaned, id];
    });
  }

  function buildInside(): ChannelInsideTarget | null {
    if (!explicitInboxChoice) return null;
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

  const trimmedPlace = place.trim();
  const outsideReady =
    !showsOutside ||
    (!outsideInsideChanged &&
      !outsideRequiresFreshChoice &&
      effectiveConnectionId.length > 0 &&
      selectableConnections.some((item) => item.id === effectiveConnectionId) &&
      (!isSendOnlyConnection || trimmedPlace.length > 0));
  const builtInside = showsInside ? buildInside() : null;
  const insideReady = !showsInside || (!insideConnectionMoved && builtInside !== null);
  const canSubmit =
    !busy && !disconnected && !pendingCheckError && !channelGone && outsideReady && insideReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'open' && builtInside) {
      await onSubmitOpen({
        connection: effectiveConnectionId,
        inside: builtInside,
        ...(isSendOnlyConnection ? { place: trimmedPlace } : {}),
      });
      return;
    }
    if (mode.kind === 'change-inside' && liveChannel && builtInside) {
      await onSubmitInside(liveChannel.id, builtInside);
      return;
    }
    if (mode.kind === 'change-outside' && liveChannel) {
      await onSubmitOutside(
        liveChannel.id,
        effectiveConnectionId,
        isSendOnlyConnection ? trimmedPlace : undefined,
        userSelectedConnection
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

        {channelGone ? (
          <InlineAlert
            variant="notice"
            message="This channel is no longer available and cannot be updated."
          />
        ) : null}

        {insideConnectionMoved ? (
          <InlineAlert
            variant="notice"
            message="This channel moved to another connection while this window was open. Close this window and review the updated channel before making changes."
          />
        ) : null}

        {outsideInsideChanged ? (
          <InlineAlert
            variant="notice"
            message="This channel's destination changed while this window was open. Close this window and review the updated channel before changing its outside end."
          />
        ) : outsideRequiresFreshChoice ? (
          <InlineAlert
            variant="notice"
            message="This channel moved to another connection while this window was open. Choose a connection below before starting confirmation."
          />
        ) : null}

        {!channelGone && !outsideInsideChanged && showsOutside ? (
          selectableConnections.length === 0 ? (
            <InlineAlert
              variant="notice"
              message="No compatible connection is ready right now. Start the connection program and wait until it shows Ready before starting confirmation."
            />
          ) : (
            <>
              {selectedConnectionNoLongerReady ? (
                <InlineAlert
                  variant="notice"
                  message="The previously selected connection is no longer ready. Choose a ready connection below or wait until it shows Ready."
                />
              ) : null}
              <Picker
                label="Connection"
                placeholder="Choose a connection…"
                items={selectableConnections.map((item) => ({
                  id: item.id,
                  label: connectionPickerLabels.get(item.id) ?? item.name,
                }))}
                selectedKey={
                  selectableConnections.some((item) => item.id === effectiveConnectionId)
                    ? effectiveConnectionId
                    : null
                }
                onSelectionChange={(key) => handleConnectionSelect(String(key ?? ''))}
                isDisabled={busy || disconnected || Boolean(pendingCheckError)}
              />
              {effectiveConnectionId && !selectedConnectionNoLongerReady && isSendOnlyConnection ? (
                <TextField
                  label="Destination address"
                  value={place}
                  onChange={setPlace}
                  placeholder="name@example.com"
                  description="OpenKit will start a confirmation for this destination. Once the code arrives there, enter it within 10 minutes."
                  isDisabled={busy || disconnected || Boolean(pendingCheckError)}
                />
              ) : effectiveConnectionId && !selectedConnectionNoLongerReady ? (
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

        {!channelGone && showsInside ? (
          <>
            {mode.kind === 'change-inside' && !selectedConnection ? (
              <InlineAlert
                variant="notice"
                message="The connection for this channel is not currently listed. Check the destination carefully before saving."
              />
            ) : null}

            {mode.kind === 'change-inside' &&
            liveChannel?.inside.kind === 'agent' &&
            !explicitInboxChoice ? (
              <InlineAlert
                variant="notice"
                message="This channel currently points to an agent. Choose an Inbox option below only if you want to switch it to Inbox."
              />
            ) : null}

            <p className="text-xs text-fg-muted">
              Inbox channels deliver fixed notices and links for items waiting on you.
            </p>

            {workspaceScopedConnectionId ? (
              <p className="text-xs text-fg-muted">
                This Workspace connection serves only{' '}
                <strong>{workspaceLabelFor(workspaceScopedConnectionId, workspaceLabels)}</strong>.
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                <RadioGroup
                  label="Workspaces included"
                  value={explicitInboxChoice ? (inboxAllWorkspaces ? 'all' : 'selected') : ''}
                  onChange={(value) => {
                    setExplicitInboxChoice(true);
                    setInboxAllWorkspaces(value === 'all');
                  }}
                  isDisabled={busy || disconnected || Boolean(pendingCheckError)}
                  items={[
                    { id: 'all', label: 'All my Workspaces' },
                    { id: 'selected', label: 'Selected Workspaces only' },
                  ]}
                />
                {explicitInboxChoice && !inboxAllWorkspaces ? (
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
                            isDisabled={busy || disconnected || Boolean(pendingCheckError)}
                          >
                            {workspaceLabelFor(ws.id, workspaceLabels)}
                          </Switch>
                        ))}
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            )}
          </>
        ) : null}

        {pendingCheckError ? (
          <InlineAlert
            variant="notice"
            message={pendingCheckError}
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

export type ConnectionDialogState =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly connectionId: string };

/**
 * Dialog for adding or editing a connection, reconciled live against current management rights
 * and page-scoped unknown-outcome verification.
 */
export function ConnectionFormDialog({
  mode,
  liveConnection,
  hasCurrentAuthority,
  programs,
  connectionOwners,
  workspaceLabels,
  disconnected,
  busy,
  checkingList,
  error,
  pendingCheckError,
  onCheckCurrentList,
  onCancel,
  onSubmitAdd,
  onSubmitEdit,
}: {
  readonly mode: ConnectionDialogState;
  readonly liveConnection: ChannelConnectionRecord | null;
  readonly hasCurrentAuthority: boolean;
  readonly programs: readonly ChannelProgramRecord[];
  readonly connectionOwners: readonly ChannelConnectionOwner[];
  readonly workspaceLabels: ReadonlyMap<string, string>;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly checkingList: boolean;
  readonly error: string | null;
  readonly pendingCheckError: string | null;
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

  const [name, setName] = useState(liveConnection?.name ?? '');
  const [programId, setProgramId] = useState(
    liveConnection?.program ?? (connectablePrograms.length === 1 ? connectablePrograms[0]!.id : '')
  );
  const [ownerKind, setOwnerKind] = useState<'user' | 'workspace' | 'server' | ''>(
    initialOwnerKind
  );
  const [ownerWorkspaceId, setOwnerWorkspaceId] = useState(
    workspaceOwners.length === 1 ? workspaceOwners[0]!.id : ''
  );
  const [enabled, setEnabled] = useState(liveConnection?.enabled ?? true);

  const editGone = mode.kind === 'edit' && liveConnection === null;
  const editUnauthorized =
    mode.kind === 'edit' &&
    liveConnection !== null &&
    (!hasCurrentAuthority || !liveConnection.canManage);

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

  const ownerNoLongerPermitted =
    mode.kind === 'add' &&
    hasCurrentAuthority &&
    connectionOwners.length > 0 &&
    ownerKind !== '' &&
    resolvedOwner === null &&
    (ownerKind !== 'workspace' || ownerWorkspaceId !== '');

  const programValid =
    mode.kind === 'edit' || connectablePrograms.some((item) => item.id === programId);
  const ownerReady = mode.kind === 'edit' || (hasCurrentAuthority && resolvedOwner !== null);
  const canSubmit =
    !busy &&
    !disconnected &&
    !pendingCheckError &&
    !editGone &&
    !editUnauthorized &&
    trimmedName.length > 0 &&
    programValid &&
    ownerReady;

  async function handleSubmit() {
    if (!canSubmit) return;
    if (mode.kind === 'edit') {
      if (!liveConnection) return;
      await onSubmitEdit({ id: liveConnection.id, name: trimmedName, enabled });
      return;
    }
    if (!resolvedOwner) return;
    await onSubmitAdd({ name: trimmedName, owner: resolvedOwner, program: programId });
  }

  const fieldsDisabled =
    busy || disconnected || Boolean(pendingCheckError) || editGone || editUnauthorized;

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

        {editGone ? (
          <InlineAlert
            variant="notice"
            message="This connection was removed and can no longer be edited."
          />
        ) : editUnauthorized ? (
          <InlineAlert
            variant="notice"
            message="You no longer have permission to manage this connection."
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
          isDisabled={fieldsDisabled}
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
                isDisabled={fieldsDisabled}
              />
            )}

            {unavailablePrograms.length > 0 ? (
              <p className="text-xs text-fg-muted">
                {unavailablePrograms.map((item) => item.name).join(', ')} require credentials stored
                in the Vault and cannot be connected from this page yet.
              </p>
            ) : null}

            {!hasCurrentAuthority || connectionOwners.length === 0 ? (
              <InlineAlert
                variant="notice"
                message="Your account does not currently have permission to add a connection."
              />
            ) : (
              <>
                {ownerNoLongerPermitted ? (
                  <InlineAlert
                    variant="notice"
                    message="Your permission to add a connection for that owner has changed. Choose an allowed owner below or close this window."
                  />
                ) : null}
                <RadioGroup
                  label="Who owns this connection"
                  value={ownerKind}
                  onChange={(value) => {
                    const next =
                      value === 'server' ? 'server' : value === 'workspace' ? 'workspace' : 'user';
                    setOwnerKind(next);
                  }}
                  isDisabled={fieldsDisabled}
                  items={[
                    ...(userOwner
                      ? [
                          {
                            id: 'user',
                            label: 'Personal (only you)',
                            content: (
                              <>
                                <span className="font-bold text-fg-strong">
                                  Personal (only you)
                                </span>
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
                                  Shared inside one Workspace.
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
              </>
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
                isDisabled={fieldsDisabled}
              />
            ) : null}
          </>
        ) : (
          <Switch isSelected={enabled} onChange={setEnabled} isDisabled={fieldsDisabled}>
            Connection enabled
          </Switch>
        )}

        {pendingCheckError ? (
          <InlineAlert
            variant="notice"
            message={pendingCheckError}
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

export type ConfirmChannelDangerState =
  | {
      readonly kind: 'close-channel';
      readonly channelId: string;
      readonly openedFingerprint: string;
    }
  | { readonly kind: 'remove-connection'; readonly connectionId: string }
  | { readonly kind: 'rotate-key'; readonly connectionId: string }
  | { readonly kind: 'declare-account'; readonly connectionId: string };

/**
 * Explicit live-reconciled confirmation dialog for ending or resetting channels and connections.
 */
export function ConfirmDangerDialog({
  state,
  hasCurrentAuthority,
  liveChannel,
  liveConnection,
  connectionLabel,
  insideLabel,
  outsideDisplay,
  affectedChannelCount,
  closeTargetChanged,
  onAcknowledgeCloseChange,
  disconnected,
  busy,
  checkingList,
  error,
  pendingCheckError,
  onCheckCurrentList,
  onCancel,
  onConfirm,
}: {
  readonly state: ConfirmChannelDangerState;
  readonly hasCurrentAuthority: boolean;
  readonly liveChannel: ChannelRecord | null;
  readonly liveConnection: ChannelConnectionRecord | null;
  readonly connectionLabel: string;
  readonly insideLabel: string;
  readonly outsideDisplay: OutsideEndDisplay;
  readonly affectedChannelCount: number;
  readonly closeTargetChanged: boolean;
  readonly onAcknowledgeCloseChange: () => void;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly checkingList: boolean;
  readonly error: string | null;
  readonly pendingCheckError: string | null;
  readonly onCheckCurrentList: () => Promise<void>;
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void>;
}) {
  const destructive = state.kind === 'close-channel' || state.kind === 'remove-connection';
  const title =
    state.kind === 'close-channel'
      ? 'Close channel?'
      : state.kind === 'remove-connection'
        ? 'Remove connection?'
        : state.kind === 'rotate-key'
          ? 'Replace connection key?'
          : 'Confirm account change?';

  const confirmLabel =
    state.kind === 'close-channel'
      ? 'Close channel'
      : state.kind === 'remove-connection'
        ? 'Remove connection'
        : state.kind === 'rotate-key'
          ? 'Replace key'
          : 'Confirm account change';

  const channelGone = state.kind === 'close-channel' && liveChannel === null;
  const connGone = state.kind !== 'close-channel' && liveConnection === null;
  const connUnauthorized =
    state.kind !== 'close-channel' &&
    liveConnection !== null &&
    (!hasCurrentAuthority || !liveConnection.canManage);
  const rotateUnsupported =
    state.kind === 'rotate-key' && liveConnection !== null && liveConnection.program !== 'own';

  const canConfirm =
    !busy &&
    !disconnected &&
    !pendingCheckError &&
    !channelGone &&
    !connGone &&
    !connUnauthorized &&
    !rotateUnsupported &&
    !(state.kind === 'close-channel' && closeTargetChanged);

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

        {channelGone ? (
          <InlineAlert variant="notice" message="This channel is already closed." />
        ) : connGone ? (
          <InlineAlert variant="notice" message="This connection was already removed." />
        ) : connUnauthorized ? (
          <InlineAlert
            variant="notice"
            message="You no longer have permission to manage this connection."
          />
        ) : rotateUnsupported ? (
          <InlineAlert
            variant="notice"
            message="Key replacement is not supported for this connection program."
          />
        ) : null}

        {state.kind === 'close-channel' && !channelGone ? (
          <>
            <p>
              Closing this channel ends it immediately and revokes its access. You will need to open
              and confirm a new channel to reconnect.
            </p>
            <dl className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken p-3 text-xs text-fg-muted">
              <div>
                <dt className="font-bold text-fg">Connection</dt>
                <dd className="break-words">{connectionLabel}</dd>
              </div>
              <div>
                <dt className="font-bold text-fg">Inside OpenKit</dt>
                <dd className="break-words">{insideLabel}</dd>
              </div>
              {outsideDisplay.kind === 'destination' ? (
                <div>
                  <dt className="font-bold text-fg">Outside destination</dt>
                  <dd className="break-words">{outsideDisplay.destination}</dd>
                </div>
              ) : outsideDisplay.kind === 'pair' ? (
                <>
                  <div>
                    <dt className="font-bold text-fg">Outside sender</dt>
                    <dd
                      className={
                        outsideDisplay.unidentifiableReason === 'whitespace'
                          ? 'break-words font-mono whitespace-pre-wrap'
                          : 'break-words'
                      }
                    >
                      {outsideDisplay.unidentifiableReason === 'whitespace'
                        ? JSON.stringify(outsideDisplay.sender)
                        : outsideDisplay.sender}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-bold text-fg">Outside place</dt>
                    <dd
                      className={
                        outsideDisplay.unidentifiableReason === 'whitespace'
                          ? 'break-words font-mono whitespace-pre-wrap'
                          : 'break-words'
                      }
                    >
                      {outsideDisplay.unidentifiableReason === 'whitespace'
                        ? JSON.stringify(outsideDisplay.place)
                        : outsideDisplay.place}
                    </dd>
                  </div>
                </>
              ) : (
                <div>
                  <dt className="font-bold text-fg">Outside place</dt>
                  <dd>Not confirmed yet</dd>
                </div>
              )}
            </dl>
            {closeTargetChanged ? (
              <InlineAlert
                variant="notice"
                message="This channel changed while this window was open. Review the updated details above and confirm before closing it."
                action={
                  <Button variant="secondary" size="sm" onPress={onAcknowledgeCloseChange}>
                    Confirm updated details
                  </Button>
                }
              />
            ) : null}
          </>
        ) : state.kind === 'remove-connection' && !connGone ? (
          <>
            <p>
              Removing <strong>{connectionLabel}</strong> disconnects it and closes every channel
              that uses it.
            </p>
            {affectedChannelCount > 0 ? (
              <p className="text-xs text-fg-muted">
                {affectedChannelCount === 1
                  ? '1 of your channels currently uses this connection and will close.'
                  : `${affectedChannelCount} of your channels currently use this connection and will close.`}
              </p>
            ) : null}
          </>
        ) : state.kind === 'rotate-key' && !connGone ? (
          <p>
            Replacing the key for <strong>{connectionLabel}</strong> invalidates the previous key,
            ends its active session immediately, and shows a new key once for you to supply to your
            program. Existing channel confirmations stay in place and do not move accounts.
          </p>
        ) : state.kind === 'declare-account' && !connGone ? (
          <p>
            When <strong>{connectionLabel}</strong> speaks through another account than before — or
            names an account for the first time — every channel on this connection stops until its
            owner confirms their outside account again.
          </p>
        ) : null}

        {pendingCheckError ? (
          <InlineAlert
            variant="notice"
            message={pendingCheckError}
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
            isDisabled={!canConfirm}
            onPress={() => void onConfirm()}
          >
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}
