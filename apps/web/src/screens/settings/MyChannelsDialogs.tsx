import {
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  RadioGroup,
  Switch,
  Tag,
  TextField,
} from '../../primitives';
import {
  analyzeOutsideValue,
  type BasisTarget,
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelInventory,
  type ChannelOutsideEnd,
  type ChannelWorkspaceOption,
  channelIdOf,
  connectionIdOf,
  type DisplayIndex,
  formatChannelTimestamp,
  formatConnectionDirection,
  formatOwnerLabel,
  isConnectionCompatibleForInbox,
  programRequiresSetup,
} from './my-channels-model';

/** Labelled, bidi-isolated, mono, non-truncated display of an outside sender and place. */
export function OutsideEndView({ outside }: { readonly outside: ChannelOutsideEnd }) {
  return (
    <dl className="grid grid-cols-1 gap-2 rounded-ok border border-separator bg-sunken/40 p-2.5 text-xs">
      {[
        { label: 'Outside sender', value: outside.sender },
        { label: 'Outside place', value: outside.place },
      ].map(({ label, value }) => {
        const analysis = analyzeOutsideValue(value);
        return (
          <div key={label} className="flex flex-col gap-0.5">
            <dt className="font-bold text-fg-muted">{label}</dt>
            <dd className="flex flex-col gap-0.5 text-fg">
              <bdi
                dir="auto"
                className="font-mono text-sm whitespace-pre-wrap break-all text-fg-strong"
              >
                {analysis.segments.map((seg, i) => (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: deterministic segments of immutable text
                    key={i}
                    className={
                      seg.kind === 'plain' ? undefined : 'rounded bg-overlay px-0.5 text-notice-fg'
                    }
                  >
                    {seg.text}
                  </span>
                ))}
              </bdi>
              {analysis.notes.length > 0 ? (
                <span className="text-xs text-notice-fg">
                  Includes {analysis.notes.join('; ')}.
                </span>
              ) : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Bounded Workspace list (never one joined sentence; invisible Workspaces remain explicit). */
export function InboxTargetView({
  inside,
  workspaces,
  workspaceBadges,
}: {
  readonly inside: ChannelInsideTarget;
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly workspaceBadges: ReadonlyMap<string, string>;
}) {
  if (inside.kind === 'agent') {
    return (
      <p className="text-xs text-fg-muted">
        Connected to an agent. Only closing this channel is available here.
      </p>
    );
  }
  if (inside.workspaces === null) {
    return <p className="text-xs text-fg-muted">Inbox · All your Workspaces</p>;
  }
  const byId = new Map(workspaces.map((item) => [item.id, item]));
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-fg-muted">Inbox · Selected Workspaces</span>
      <ul className="flex flex-wrap gap-1.5" aria-label="Included Workspaces">
        {inside.workspaces.map((id) => {
          const ws = byId.get(id);
          const badge = workspaceBadges.get(id);
          return (
            <li
              key={id}
              className="inline-flex items-center gap-1.5 rounded-ok border border-border bg-sunken px-2 py-0.5 text-xs text-fg"
            >
              <span>{ws ? ws.name : 'Workspace no longer visible'}</span>
              {badge ? <Tag>{badge}</Tag> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export interface PageDraft {
  readonly target: BasisTarget;
  readonly basis: string;
  readonly name: string;
  readonly ownerKey: string;
  readonly programId: string;
  readonly enabled: boolean;
  readonly connectionId: string;
  readonly place: string;
  readonly inboxScope: 'all' | 'selected';
  readonly workspaceIds: readonly string[];
  readonly code: string;
  readonly error: string | null;
  readonly unknownOutcome: boolean;
}

const DIALOG_COPY: Readonly<Record<string, { readonly title: string; readonly submit: string }>> = {
  'add-connection': { title: 'Add connection', submit: 'Add connection' },
  'edit-connection': { title: 'Edit connection', submit: 'Save changes' },
  'replace-key': { title: 'Replace connection key?', submit: 'Replace key' },
  'declare-account-change': { title: 'Declare account change?', submit: 'Confirm account change' },
  'remove-connection': { title: 'Remove connection?', submit: 'Remove connection' },
  'open-channel': { title: 'Open channel', submit: 'Start confirmation' },
  'move-channel': { title: 'Move or start confirmation again', submit: 'Start confirmation' },
  'change-inside': { title: 'Choose Workspaces', submit: 'Save Workspaces' },
  'confirm-code': { title: 'Enter confirmation code', submit: 'Confirm code' },
  'close-channel': { title: 'Close channel?', submit: 'Close channel' },
};

export const ownerSelectionKey = (owner: ChannelConnectionOwner): string =>
  owner.kind === 'server' ? 'server' : `${owner.kind}:${owner.id}`;

export const resolveOwnerByKey = (
  key: string,
  owners: readonly ChannelConnectionOwner[]
): ChannelConnectionOwner | null => owners.find((item) => ownerSelectionKey(item) === key) ?? null;

export function createInitialDraft(
  target: BasisTarget,
  basis: string,
  inventory: ChannelInventory
): PageDraft {
  const base: PageDraft = {
    target,
    basis,
    name: '',
    ownerKey: '',
    programId: '',
    enabled: true,
    connectionId: '',
    place: '',
    inboxScope: 'all',
    workspaceIds: [],
    code: '',
    error: null,
    unknownOutcome: false,
  };
  if (target.kind === 'add-connection') {
    const connectable = inventory.programs.filter((p) => !programRequiresSetup(p));
    const owner =
      inventory.connectionOwners.find((o) => o.kind === 'user') ?? inventory.connectionOwners[0];
    return {
      ...base,
      programId: connectable.length === 1 ? connectable[0]!.id : '',
      ownerKey: owner ? ownerSelectionKey(owner) : '',
    };
  }
  if (target.kind === 'edit-connection') {
    const conn = inventory.connections.find((c) => c.id === target.connectionId);
    return { ...base, name: conn?.name ?? '', enabled: conn?.enabled ?? true };
  }
  if (target.kind === 'open-channel') {
    const ready = inventory.connections.filter((c) => c.enabled && c.ready && c.input !== null);
    const only = ready.length === 1 ? ready[0]! : undefined;
    return {
      ...base,
      connectionId: only?.id ?? '',
      inboxScope: only?.owner.kind === 'workspace' ? 'selected' : 'all',
      workspaceIds: only?.owner.kind === 'workspace' ? [only.owner.id] : [],
    };
  }
  if (target.kind === 'move-channel') {
    const ch = inventory.channels.find((item) => item.id === target.channelId);
    const ok =
      ch?.inside.kind === 'inbox' &&
      inventory.connections.some(
        (c) =>
          c.id === ch.connection &&
          isConnectionCompatibleForInbox(
            c,
            ch.inside as Extract<ChannelInsideTarget, { kind: 'inbox' }>
          )
      );
    return { ...base, connectionId: ok && ch ? ch.connection : '' };
  }
  if (target.kind === 'change-inside') {
    const ch = inventory.channels.find((item) => item.id === target.channelId);
    if (ch?.inside.kind === 'inbox') {
      return {
        ...base,
        inboxScope: ch.inside.workspaces === null ? 'all' : 'selected',
        workspaceIds: ch.inside.workspaces ? [...ch.inside.workspaces] : [],
      };
    }
  }
  return base;
}

function DialogStatusBanner({
  offline,
  basisGone,
  basisChanged,
  unknownOutcome,
  gateOpen,
  isClose,
  error,
  submitting,
  refreshingList,
  onReviewAgain,
  onRefreshList,
}: {
  readonly offline: boolean;
  readonly basisGone: boolean;
  readonly basisChanged: boolean;
  readonly unknownOutcome: boolean;
  readonly gateOpen: boolean;
  readonly isClose: boolean;
  readonly error: string | null;
  readonly submitting: boolean;
  readonly refreshingList: boolean;
  readonly onReviewAgain: () => void;
  readonly onRefreshList: () => void;
}) {
  if (offline) {
    return (
      <InlineAlert
        variant="notice"
        message="You are offline. Actions, including closing a channel, are paused until you reconnect."
      />
    );
  }
  if (basisGone) {
    return (
      <InlineAlert
        variant="notice"
        message="This changed while you were looking and is no longer available."
      />
    );
  }
  if (basisChanged) {
    return (
      <InlineAlert
        variant="notice"
        message="This changed while you were looking. Review the updated details before continuing."
        action={
          <Button variant="secondary" size="sm" isDisabled={submitting} onPress={onReviewAgain}>
            Review again
          </Button>
        }
      />
    );
  }
  if (unknownOutcome) {
    return (
      <InlineAlert
        variant="notice"
        message={
          error ??
          "Couldn't confirm whether this completed. Check the current list before trying again."
        }
        action={
          gateOpen ? (
            <Button variant="secondary" size="sm" onPress={onReviewAgain}>
              Review again
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              isDisabled={refreshingList}
              onPress={onRefreshList}
            >
              Try again
            </Button>
          )
        }
      />
    );
  }
  if (!gateOpen && !isClose) {
    return (
      <InlineAlert
        variant="notice"
        message="Waiting for a fresh list before sending changes."
        action={
          <Button variant="secondary" size="sm" isDisabled={refreshingList} onPress={onRefreshList}>
            Try again
          </Button>
        }
      />
    );
  }
  return error ? <InlineAlert message={error} /> : null;
}

function WorkspaceScopeFields({
  wsScopedConnId,
  inboxScope,
  workspaceIds,
  workspaces,
  workspaceBadges,
  frozen,
  onChange,
}: {
  readonly wsScopedConnId: string | null;
  readonly inboxScope: 'all' | 'selected';
  readonly workspaceIds: readonly string[];
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly workspaceBadges: ReadonlyMap<string, string>;
  readonly frozen: boolean;
  readonly onChange: (patch: Partial<PageDraft>) => void;
}) {
  if (wsScopedConnId) {
    return (
      <p className="text-xs text-fg-muted">
        This Workspace connection serves only{' '}
        <strong>
          {workspaces.find((w) => w.id === wsScopedConnId)?.name ?? 'Workspace no longer visible'}
        </strong>
        .
      </p>
    );
  }
  const visibleIds = new Set(workspaces.map((w) => w.id));
  const invisibleIds = workspaceIds.filter((id) => !visibleIds.has(id));
  const toggle = (id: string) =>
    onChange({
      workspaceIds: workspaceIds.includes(id)
        ? workspaceIds.filter((x) => x !== id)
        : [...workspaceIds, id],
    });
  return (
    <div className="flex flex-col gap-2">
      <RadioGroup
        label="Workspaces included"
        value={inboxScope}
        onChange={(v) => onChange({ inboxScope: v === 'all' ? 'all' : 'selected' })}
        isDisabled={frozen}
        items={[
          { id: 'all', label: 'All my Workspaces' },
          { id: 'selected', label: 'Selected Workspaces only' },
        ]}
      />
      {inboxScope === 'selected' ? (
        <div className="flex flex-col gap-1.5 pl-1">
          {invisibleIds.map((id) => (
            <Switch key={id} isSelected onChange={() => toggle(id)} isDisabled={frozen}>
              <span>Workspace no longer visible</span>
            </Switch>
          ))}
          {workspaces.length === 0 && invisibleIds.length === 0 ? (
            <p className="text-xs text-fg-muted">No Workspaces are available yet.</p>
          ) : null}
          {workspaces.map((ws) => {
            const badge = workspaceBadges.get(ws.id);
            return (
              <Switch
                key={ws.id}
                isSelected={workspaceIds.includes(ws.id)}
                onChange={() => toggle(ws.id)}
                isDisabled={frozen}
              >
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span>{ws.name}</span>
                  {badge ? <Tag>{badge}</Tag> : null}
                </span>
              </Switch>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Single modal dialog for every My channels action, governed by one basis and one gate. */
export function MyChannelsDialog({
  draft,
  currentBasis,
  inventory,
  workspaces,
  display,
  callerUserId,
  gateOpen,
  offline,
  submitting,
  refreshingList,
  onChange,
  onReviewAgain,
  onRefreshList,
  onCancel,
  onSubmit,
}: {
  readonly draft: PageDraft;
  readonly currentBasis: string | null;
  readonly inventory: ChannelInventory;
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly display: DisplayIndex;
  readonly callerUserId: string;
  readonly gateOpen: boolean;
  readonly offline: boolean;
  readonly submitting: boolean;
  readonly refreshingList: boolean;
  readonly onChange: (patch: Partial<PageDraft>) => void;
  readonly onReviewAgain: () => void;
  readonly onRefreshList: () => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}) {
  const isClose = draft.target.kind === 'close-channel';
  const basisGone = currentBasis === null;
  const basisChanged = !basisGone && currentBasis !== draft.basis;
  const frozen = submitting || offline || basisGone || basisChanged || (!gateOpen && !isClose);

  const chId = channelIdOf(draft.target);
  const connId = connectionIdOf(draft.target);
  const targetChannel = chId ? (inventory.channels.find((c) => c.id === chId) ?? null) : null;
  const targetConnection = connId
    ? (inventory.connections.find((c) => c.id === connId) ?? null)
    : null;

  const programName = (id: string) => inventory.programs.find((p) => p.id === id)?.name ?? id;
  const connectable = inventory.programs.filter((p) => !programRequiresSetup(p));
  const unavailable = inventory.programs.filter((p) => programRequiresSetup(p));
  const readyConnections = inventory.connections.filter(
    (c) => c.enabled && c.ready && c.input !== null
  );
  const moveConnections =
    draft.target.kind === 'move-channel' && targetChannel?.inside.kind === 'inbox'
      ? inventory.connections.filter((c) =>
          isConnectionCompatibleForInbox(
            c,
            targetChannel.inside as Extract<ChannelInsideTarget, { kind: 'inbox' }>
          )
        )
      : [];

  const chosenConn: ChannelConnectionRecord | null =
    draft.target.kind === 'open-channel' || draft.target.kind === 'move-channel'
      ? (inventory.connections.find((c) => c.id === draft.connectionId) ?? null)
      : draft.target.kind === 'change-inside' && targetChannel
        ? (inventory.connections.find((c) => c.id === targetChannel.connection) ?? null)
        : null;
  const wsScopedConnId = chosenConn?.owner.kind === 'workspace' ? chosenConn.owner.id : null;
  const isSendOnly = chosenConn?.input === false;
  const affectedChannels = targetConnection
    ? inventory.channels.filter((ch) => ch.connection === targetConnection.id)
    : [];

  const inputValid = (() => {
    switch (draft.target.kind) {
      case 'add-connection':
        return (
          draft.name.trim().length > 0 &&
          connectable.some((p) => p.id === draft.programId) &&
          resolveOwnerByKey(draft.ownerKey, inventory.connectionOwners) !== null
        );
      case 'edit-connection':
        return draft.name.trim().length > 0 && targetConnection !== null;
      case 'open-channel':
        return (
          readyConnections.some((c) => c.id === draft.connectionId) &&
          (!isSendOnly || draft.place.trim().length > 0) &&
          (wsScopedConnId !== null || draft.inboxScope === 'all' || draft.workspaceIds.length > 0)
        );
      case 'move-channel':
        return (
          moveConnections.some((c) => c.id === draft.connectionId) &&
          (!isSendOnly || draft.place.trim().length > 0)
        );
      case 'change-inside':
        return (
          wsScopedConnId !== null || draft.inboxScope === 'all' || draft.workspaceIds.length > 0
        );
      case 'confirm-code':
        return draft.code.trim().length > 0;
      default:
        return true;
    }
  })();

  const copy = DIALOG_COPY[draft.target.kind] ?? { title: 'Channel action', submit: 'Continue' };
  const connList = draft.target.kind === 'open-channel' ? readyConnections : moveConnections;

  return (
    <Modal
      isOpen
      size="M"
      isDismissable={!submitting}
      onOpenChange={(open) => {
        if (!open && !submitting) onCancel();
      }}
    >
      <Dialog title={copy.title} closeLabel={submitting ? undefined : 'Close'}>
        <DialogStatusBanner
          offline={offline}
          basisGone={basisGone}
          basisChanged={basisChanged}
          unknownOutcome={draft.unknownOutcome}
          gateOpen={gateOpen}
          isClose={isClose}
          error={draft.error}
          submitting={submitting}
          refreshingList={refreshingList}
          onReviewAgain={onReviewAgain}
          onRefreshList={onRefreshList}
        />

        {!basisGone && draft.target.kind === 'add-connection' ? (
          <>
            <p className="text-xs text-fg-muted">
              Whoever runs this program can write messages in the name of each person who confirms a
              channel on it, and can read every message sent through it.
            </p>
            <TextField
              label="Name"
              value={draft.name}
              onChange={(name) => onChange({ name })}
              placeholder="Personal bridge or team bot"
              isDisabled={frozen}
            />
            {connectable.length > 1 ? (
              <RadioGroup
                label="Program"
                value={draft.programId}
                onChange={(programId) => onChange({ programId })}
                isDisabled={frozen}
                items={connectable.map((p) => ({ id: p.id, label: p.name }))}
              />
            ) : connectable.length === 1 ? (
              <p className="text-xs text-fg-muted">
                Program: <strong>{connectable[0]!.name}</strong>
              </p>
            ) : null}
            {unavailable.length > 0 ? (
              <p className="text-xs text-fg-muted">
                {unavailable.map((p) => p.name).join(', ')} require additional credential setup and
                cannot be added here yet.
              </p>
            ) : null}
            <RadioGroup
              label="Who manages this connection"
              value={draft.ownerKey}
              onChange={(ownerKey) => onChange({ ownerKey })}
              isDisabled={frozen}
              items={inventory.connectionOwners.map((owner) => {
                const text = formatOwnerLabel(owner, workspaces, callerUserId);
                const wsBadge =
                  owner.kind === 'workspace'
                    ? (display.workspaceBadges.get(owner.id) ?? null)
                    : null;
                return {
                  id: ownerSelectionKey(owner),
                  label: wsBadge ? `${text} (${wsBadge})` : text,
                  content: (
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span>{text}</span>
                      {wsBadge ? <Tag>{wsBadge}</Tag> : null}
                    </span>
                  ),
                };
              })}
            />
          </>
        ) : null}

        {!basisGone && draft.target.kind === 'edit-connection' && targetConnection ? (
          <>
            <TextField
              label="Name"
              value={draft.name}
              onChange={(name) => onChange({ name })}
              isDisabled={frozen}
            />
            <Switch
              isSelected={draft.enabled}
              onChange={(enabled) => onChange({ enabled })}
              isDisabled={frozen}
            >
              Enabled
            </Switch>
          </>
        ) : null}

        {!basisGone && draft.target.kind === 'replace-key' && targetConnection ? (
          <p>
            Replace the program key for <strong>{targetConnection.name}</strong>? The current key
            stops working right away, and any previous key shown on this page is cleared as soon as
            you confirm.
          </p>
        ) : null}

        {!basisGone &&
        (draft.target.kind === 'declare-account-change' ||
          draft.target.kind === 'remove-connection') &&
        targetConnection ? (
          <>
            <p>
              {draft.target.kind === 'remove-connection'
                ? `Remove "${targetConnection.name}"? Every channel using it will be closed.`
                : `Declare that the outside account for "${targetConnection.name}" changed? Open channels on it will require fresh confirmation.`}
            </p>
            {affectedChannels.length > 0 ? (
              <ul className="flex flex-col gap-1.5" aria-label="Affected channels">
                {affectedChannels.map((ch) => (
                  <li
                    key={ch.id}
                    className="rounded-ok border border-separator bg-sunken/40 p-2 text-xs"
                  >
                    <InboxTargetView
                      inside={ch.inside}
                      workspaces={workspaces}
                      workspaceBadges={display.workspaceBadges}
                    />
                    {ch.outside ? (
                      <div className="mt-1.5">
                        <OutsideEndView outside={ch.outside} />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-fg-muted">No channels currently use this connection.</p>
            )}
          </>
        ) : null}

        {!basisGone &&
        (draft.target.kind === 'open-channel' || draft.target.kind === 'move-channel') ? (
          <>
            {draft.target.kind === 'move-channel' && targetChannel ? (
              <InboxTargetView
                inside={targetChannel.inside}
                workspaces={workspaces}
                workspaceBadges={display.workspaceBadges}
              />
            ) : null}
            {connList.length === 0 ? (
              <InlineAlert
                variant="notice"
                message={
                  draft.target.kind === 'move-channel'
                    ? 'No compatible ready connection is available. Workspace connections only serve channels covering that single Workspace.'
                    : 'No ready connection is available.'
                }
              />
            ) : (
              <RadioGroup
                label="Connection"
                value={draft.connectionId}
                onChange={(connectionId) => {
                  const next = inventory.connections.find((c) => c.id === connectionId);
                  onChange(
                    draft.target.kind === 'open-channel' && next?.owner.kind === 'workspace'
                      ? { connectionId, inboxScope: 'selected', workspaceIds: [next.owner.id] }
                      : { connectionId }
                  );
                }}
                isDisabled={frozen}
                items={connList.map((conn) => {
                  const dupBadge = display.connectionBadges.get(conn.id);
                  const ownerWsBadge =
                    conn.owner.kind === 'workspace'
                      ? (display.workspaceBadges.get(conn.owner.id) ?? null)
                      : null;
                  return {
                    id: conn.id,
                    label: dupBadge ? `${conn.name} (${dupBadge})` : conn.name,
                    content: (
                      <span className="flex flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-1.5 font-medium text-fg-strong">
                          <span>{conn.name}</span>
                          {dupBadge ? <Tag>{dupBadge}</Tag> : null}
                        </span>
                        <span className="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
                          <span>{programName(conn.program)}</span>
                          <span>·</span>
                          <span>{formatConnectionDirection(conn.input)}</span>
                          <span>·</span>
                          <span>{formatOwnerLabel(conn.owner, workspaces, callerUserId)}</span>
                          {ownerWsBadge ? <Tag>{ownerWsBadge}</Tag> : null}
                          {conn.account ? <span>· Account: {conn.account}</span> : null}
                        </span>
                      </span>
                    ),
                  };
                })}
              />
            )}
            {draft.target.kind === 'move-channel' &&
            readyConnections.length > moveConnections.length ? (
              <p className="text-xs text-fg-muted">
                Only connections compatible with this channel&apos;s Workspaces are offered.
              </p>
            ) : null}
            {chosenConn && isSendOnly ? (
              <TextField
                label="Destination address"
                value={draft.place}
                onChange={(place) => onChange({ place })}
                placeholder="name@example.com"
                description="OpenKit sends a confirmation code to this destination. Enter the code once it arrives."
                isDisabled={frozen}
              />
            ) : chosenConn ? (
              <p className="text-xs text-fg-muted">
                OpenKit will issue a one-time confirmation code for you to send from your outside
                account.
              </p>
            ) : null}
          </>
        ) : null}

        {!basisGone &&
        (draft.target.kind === 'open-channel' || draft.target.kind === 'change-inside') ? (
          <WorkspaceScopeFields
            wsScopedConnId={wsScopedConnId}
            inboxScope={draft.inboxScope}
            workspaceIds={draft.workspaceIds}
            workspaces={workspaces}
            workspaceBadges={display.workspaceBadges}
            frozen={frozen}
            onChange={onChange}
          />
        ) : null}

        {!basisGone && draft.target.kind === 'confirm-code' && targetChannel ? (
          <>
            <p className="text-xs text-fg-muted">
              Valid until {formatChannelTimestamp(targetChannel.expiresAt)}.
            </p>
            {targetChannel.outside ? <OutsideEndView outside={targetChannel.outside} /> : null}
            <TextField
              label="Confirmation code"
              value={basisChanged ? '' : draft.code}
              onChange={(code) => onChange({ code })}
              autoComplete="off"
              isDisabled={frozen}
            />
          </>
        ) : null}

        {!basisGone && draft.target.kind === 'close-channel' && targetChannel ? (
          <>
            <p>
              Close this channel? Messages will stop immediately and its outside access will be
              revoked.
            </p>
            <InboxTargetView
              inside={targetChannel.inside}
              workspaces={workspaces}
              workspaceBadges={display.workspaceBadges}
            />
            {targetChannel.outside ? <OutsideEndView outside={targetChannel.outside} /> : null}
          </>
        ) : null}

        <DialogFooter>
          <Button variant="secondary" isDisabled={submitting} onPress={onCancel}>
            Cancel
          </Button>
          {!basisGone ? (
            <Button
              variant={
                isClose || draft.target.kind === 'remove-connection' ? 'negative' : 'primary'
              }
              isDisabled={frozen || draft.unknownOutcome || !inputValid}
              onPress={onSubmit}
            >
              {submitting ? 'Working…' : copy.submit}
            </Button>
          ) : null}
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}
