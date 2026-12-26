import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type QueryKey, useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  Menu,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  Switch,
  Tag,
  TextField,
  useObservedQuery,
} from '../../primitives';
import { accountGeneration } from '../account/generation';
import { accountChannelsKey, useAccountAdmission, useAccountIdentity } from '../account/session';
import {
  createInitialDraft,
  InboxTargetView,
  MyChannelsDialog,
  OutsideEndView,
  type PageDraft,
  resolveOwnerByKey,
} from './MyChannelsDialogs';
import {
  type BasisTarget,
  buildDisplayIndex,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelInventory,
  type ChannelListSnapshot,
  type ChannelRecord,
  type ChannelSecret,
  type ChannelWorkspaceOption,
  computeBasis,
  type DisplayIndex,
  formatChannelTimestamp,
  formatConnectionDirection,
  formatOwnerLabel,
  formatRefusalMessage,
  hasForeignPersonalOwner,
  isConnectionCompatibleForInbox,
  isDefiniteRefusal,
  latestSettledSeq,
  nextSyncSeq,
  programRequiresSetup,
  reconcileSecrets,
  recordOperationSettled,
  type SecretPayload,
} from './my-channels-model';

const SUBTITLE =
  'Connect your OpenKit inbox to chat apps and external programs. Approvals and decisions always stay in OpenKit.';
const LIST_STALE_AFTER_MS = 60_000;
const WAITING_POLL_MS = 5_000;
const OPERATION_TIMEOUT_MS = 30_000;

interface ActionOutcome {
  readonly notice: string;
  readonly secret?: SecretPayload;
}

interface PendingAction {
  readonly run: (signal: AbortSignal) => Promise<ActionOutcome>;
  readonly startedGeneration: number;
  readonly fromDialog: boolean;
}

const isUnauthorized = (error: unknown): boolean =>
  error instanceof ApiCallError && error.status === 401;

function useQueryInvalidated(queryKey: QueryKey): boolean {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient]
  );
  const getSnapshot = useCallback(
    () => queryClient.getQueryState(queryKey)?.isInvalidated === true,
    [queryClient, queryKey]
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

const keySecret = (res: {
  connection: { id: string };
  key: string | null;
}): SecretPayload | undefined =>
  res.key ? { kind: 'key', connectionId: res.connection.id, value: res.key } : undefined;

const codeSecret = (res: {
  channel: { id: string; connection: string; since: string };
  code: string | null;
}): SecretPayload | undefined =>
  res.code
    ? {
        kind: 'code',
        channelId: res.channel.id,
        connectionId: res.channel.connection,
        since: res.channel.since,
        value: res.code,
      }
    : undefined;

/** Single operation builder so every mutation flows through `send` without duplicating wrappers. */
function buildOperationRunner(
  client: CoreClient,
  inventory: ChannelInventory,
  target: BasisTarget,
  draft: PageDraft | null
): { readonly replacesKeyForConnectionId?: string; readonly run: PendingAction['run'] } | null {
  const inboxFor = (owner: ChannelConnectionRecord['owner'] | undefined): ChannelInsideTarget =>
    owner?.kind === 'workspace'
      ? { kind: 'inbox', workspaces: [owner.id] }
      : draft?.inboxScope === 'selected'
        ? { kind: 'inbox', workspaces: [...draft.workspaceIds] }
        : { kind: 'inbox', workspaces: null };

  switch (target.kind) {
    case 'add-connection': {
      const owner = draft ? resolveOwnerByKey(draft.ownerKey, inventory.connectionOwners) : null;
      if (!draft || !owner) return null;
      const input = {
        name: draft.name.trim(),
        owner,
        program: draft.programId,
        settings: {} as const,
      };
      return {
        run: async (signal) => {
          const res = await client.operations['channel.connection-add'](input, { signal });
          return { notice: `Connection "${res.connection.name}" added.`, secret: keySecret(res) };
        },
      };
    }
    case 'edit-connection': {
      if (!draft) return null;
      const change = {
        kind: 'settings' as const,
        name: draft.name.trim(),
        settings: {} as const,
        enabled: draft.enabled,
      };
      return {
        run: async (signal) => {
          await client.operations['channel.connection-update'](
            { id: target.connectionId, change },
            { signal }
          );
          return { notice: 'Connection settings saved.' };
        },
      };
    }
    case 'replace-key':
      return {
        replacesKeyForConnectionId: target.connectionId,
        run: async (signal) => {
          const res = await client.operations['channel.connection-update'](
            { id: target.connectionId, change: { kind: 'key' } },
            { signal }
          );
          return { notice: 'Connection key replaced.', secret: keySecret(res) };
        },
      };
    case 'declare-account-change':
      return {
        run: async (signal) => {
          await client.operations['channel.connection-update'](
            { id: target.connectionId, change: { kind: 'account' } },
            { signal }
          );
          return { notice: 'Account change recorded. Confirm affected channels again.' };
        },
      };
    case 'remove-connection':
      return {
        run: async (signal) => {
          await client.operations['channel.connection-remove'](
            { id: target.connectionId },
            { signal }
          );
          return { notice: 'Connection removed.' };
        },
      };
    case 'retry-connection':
      return {
        run: async (signal) => {
          await client.operations['channel.connection-retry'](
            { id: target.connectionId },
            { signal }
          );
          return { notice: 'Connection check requested.' };
        },
      };
    case 'open-channel': {
      const conn = draft
        ? inventory.connections.find((c) => c.id === draft.connectionId)
        : undefined;
      if (!draft || !conn) return null;
      const place = conn.input === false ? draft.place.trim() : undefined;
      const inside = inboxFor(conn.owner);
      return {
        run: async (signal) => {
          const res = await client.operations['channel.open'](
            { connection: conn.id, inside, ...(place ? { place } : {}) },
            { signal }
          );
          return { notice: 'Confirmation started.', secret: codeSecret(res) };
        },
      };
    }
    case 'move-channel': {
      const conn = draft
        ? inventory.connections.find((c) => c.id === draft.connectionId)
        : undefined;
      if (!draft || !conn) return null;
      const place = conn.input === false ? draft.place.trim() : undefined;
      return {
        run: async (signal) => {
          const res = await client.operations['channel.update'](
            {
              id: target.channelId,
              change: { kind: 'outside', connection: conn.id, ...(place ? { place } : {}) },
            },
            { signal }
          );
          return { notice: 'Confirmation started again.', secret: codeSecret(res) };
        },
      };
    }
    case 'change-inside': {
      if (!draft) return null;
      const ch = inventory.channels.find((item) => item.id === target.channelId);
      const conn = ch ? inventory.connections.find((c) => c.id === ch.connection) : undefined;
      const inside = inboxFor(conn?.owner);
      return {
        run: async (signal) => {
          await client.operations['channel.update'](
            { id: target.channelId, change: { kind: 'inside', inside } },
            { signal }
          );
          return { notice: 'Workspaces updated.' };
        },
      };
    }
    case 'confirm-code': {
      if (!draft) return null;
      const answer = draft.code.trim();
      return {
        run: async (signal) => {
          await client.operations['channel.confirm']({ id: target.channelId, answer }, { signal });
          return { notice: 'Channel confirmed and open.' };
        },
      };
    }
    case 'confirm-incoming': {
      const ch = inventory.channels.find((item) => item.id === target.channelId);
      if (!ch?.outside) return null;
      const answer = { place: ch.outside.place, sender: ch.outside.sender };
      return {
        run: async (signal) => {
          await client.operations['channel.confirm']({ id: target.channelId, answer }, { signal });
          return { notice: 'Account confirmed. Channel is now open.' };
        },
      };
    }
    case 'pause-channel':
    case 'resume-channel':
    case 'renew-channel': {
      const kind =
        target.kind === 'pause-channel'
          ? 'pause'
          : target.kind === 'resume-channel'
            ? 'resume'
            : 'renew';
      const notice =
        kind === 'pause'
          ? 'Channel paused.'
          : kind === 'resume'
            ? 'Channel resumed.'
            : 'Channel access renewed.';
      return {
        run: async (signal) => {
          await client.operations['channel.update'](
            { id: target.channelId, change: { kind } },
            { signal }
          );
          return { notice };
        },
      };
    }
    case 'close-channel':
      return {
        run: async (signal) => {
          await client.operations['channel.close']({ id: target.channelId }, { signal });
          return { notice: 'Channel closed.' };
        },
      };
  }
}

function RowSecretPanel({
  secret,
  validUntil,
  onDone,
}: {
  readonly secret: ChannelSecret;
  readonly validUntil?: string | null;
  readonly onDone: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle');
  const isKey = secret.kind === 'key';
  const copyValue = async () => {
    try {
      await navigator.clipboard.writeText(secret.value);
      setCopyState('done');
    } catch {
      setCopyState('failed');
    }
  };
  return (
    <section
      className="flex flex-col gap-2 rounded-ok border border-info-fg bg-sunken/50 p-3 text-xs"
      aria-label={isKey ? 'One-time connection key' : 'One-time confirmation code'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-bold text-fg-strong">
          {isKey ? 'Connection key (shown once)' : 'Confirmation code (shown once)'}
        </p>
        {!isKey && validUntil ? (
          <span className="text-fg-muted">Valid until {formatChannelTimestamp(validUntil)}</span>
        ) : null}
      </div>
      <p className="text-fg-muted">
        {isKey
          ? 'Copy this key now and supply it to your program. Once you press Done or leave this page, it is not shown again.'
          : 'Send this code from your outside account, then confirm the account once it appears here.'}
      </p>
      <Switch isSelected={revealed} onChange={setRevealed}>
        {isKey ? 'Reveal key' : 'Reveal confirmation code'}
      </Switch>
      {revealed ? (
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
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onPress={() => void copyValue()}>
          Copy
        </Button>
        <Button variant="primary" size="sm" onPress={onDone}>
          Done
        </Button>
      </div>
    </section>
  );
}

function ChannelCard({
  ch,
  conn,
  workspaces,
  display,
  rowCode,
  gateOpen,
  offline,
  onOpenDialog,
  onRowAction,
  onDismissSecret,
}: {
  readonly ch: ChannelRecord;
  readonly conn: ChannelConnectionRecord | undefined;
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly display: DisplayIndex;
  readonly rowCode: ChannelSecret | undefined;
  readonly gateOpen: boolean;
  readonly offline: boolean;
  readonly onOpenDialog: (target: BasisTarget) => void;
  readonly onRowAction: (target: BasisTarget) => void;
  readonly onDismissSecret: (id: string) => void;
}) {
  const connName = conn?.name ?? 'Removed connection';
  const connBadge = conn ? (display.connectionBadges.get(conn.id) ?? null) : null;
  const chBadge = display.channelBadges.get(ch.id) ?? null;
  const isAgent = ch.inside.kind === 'agent';
  const menuLabel = chBadge
    ? `More actions for ${connName} (${chBadge})`
    : connBadge
      ? `More actions for ${connName} (${connBadge})`
      : `More actions for ${connName}`;
  const expiredNotice = (
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-xs text-fg-muted">
        Confirmation code expired or cleared. Start again for a new code.
      </span>
      <Button
        variant="secondary"
        size="sm"
        isDisabled={!gateOpen}
        onPress={() => onOpenDialog({ kind: 'move-channel', channelId: ch.id })}
      >
        Start again
      </Button>
    </div>
  );

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-fg-strong">{connName}</span>
            {connBadge ? <Tag>{connBadge}</Tag> : null}
            {chBadge ? <Tag>{chBadge}</Tag> : null}
            <StatusLight
              size="sm"
              tone={
                ch.state === 'open' ? 'positive' : ch.state === 'waiting' ? 'notice' : 'neutral'
              }
            >
              {ch.state === 'open' ? 'Open' : ch.state === 'waiting' ? 'Waiting' : 'Paused'}
            </StatusLight>
          </div>
          {isAgent ? (
            <Button
              variant="secondary"
              size="sm"
              isDisabled={offline}
              onPress={() => onOpenDialog({ kind: 'close-channel', channelId: ch.id })}
            >
              Close channel
            </Button>
          ) : (
            <Menu
              icon="more"
              label={menuLabel}
              onAction={(key) => {
                if (key === 'pause') onRowAction({ kind: 'pause-channel', channelId: ch.id });
                else if (key === 'resume')
                  onRowAction({ kind: 'resume-channel', channelId: ch.id });
                else if (key === 'renew') onRowAction({ kind: 'renew-channel', channelId: ch.id });
                else if (key === 'inside')
                  onOpenDialog({ kind: 'change-inside', channelId: ch.id });
                else if (key === 'move') onOpenDialog({ kind: 'move-channel', channelId: ch.id });
                else if (key === 'close') onOpenDialog({ kind: 'close-channel', channelId: ch.id });
              }}
              items={[
                ...(ch.state === 'open'
                  ? [{ id: 'pause', label: 'Pause', isDisabled: !gateOpen }]
                  : []),
                ...(ch.state === 'paused'
                  ? [{ id: 'resume', label: 'Resume', isDisabled: !gateOpen }]
                  : []),
                ...(ch.state !== 'waiting'
                  ? [{ id: 'renew', label: 'Renew access', isDisabled: !gateOpen }]
                  : []),
                { id: 'inside', label: 'Choose Workspaces', isDisabled: !gateOpen },
                { id: 'move', label: 'Move or start again', isDisabled: !gateOpen },
                { id: 'close', label: 'Close channel', isDisabled: offline },
              ]}
            />
          )}
        </div>

        <InboxTargetView
          inside={ch.inside}
          workspaces={workspaces}
          workspaceBadges={display.workspaceBadges}
        />
        {ch.problem ? <InlineAlert variant="notice" message={ch.problem} /> : null}
        {rowCode ? (
          <RowSecretPanel
            secret={rowCode}
            validUntil={ch.expiresAt}
            onDone={() => onDismissSecret(rowCode.id)}
          />
        ) : null}

        {!isAgent && ch.state === 'waiting' ? (
          conn?.input === false ? (
            <div className="flex flex-col gap-2">
              {ch.outside ? <OutsideEndView outside={ch.outside} /> : null}
              {ch.expiresAt === null ? (
                expiredNotice
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="primary"
                    size="sm"
                    isDisabled={!gateOpen}
                    onPress={() => onOpenDialog({ kind: 'confirm-code', channelId: ch.id })}
                  >
                    Enter confirmation code
                  </Button>
                  <span className="text-xs text-fg-muted">
                    Valid until {formatChannelTimestamp(ch.expiresAt)}
                  </span>
                </div>
              )}
            </div>
          ) : ch.outside ? (
            <div className="flex flex-col gap-2">
              <OutsideEndView outside={ch.outside} />
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="primary"
                  size="sm"
                  isDisabled={!gateOpen}
                  onPress={() => onRowAction({ kind: 'confirm-incoming', channelId: ch.id })}
                >
                  Confirm account
                </Button>
                <span className="text-xs text-fg-muted">Accept only if this is you.</span>
              </div>
            </div>
          ) : ch.expiresAt === null ? (
            expiredNotice
          ) : !rowCode ? (
            <p className="text-xs text-fg-muted">
              Waiting for your outside account to send the code. Valid until{' '}
              {formatChannelTimestamp(ch.expiresAt)}.
            </p>
          ) : null
        ) : ch.outside ? (
          <OutsideEndView outside={ch.outside} />
        ) : null}

        {!isAgent && ch.state !== 'waiting' && ch.expiresAt ? (
          <p className="text-xs text-fg-muted">
            Access valid until {formatChannelTimestamp(ch.expiresAt)}
          </p>
        ) : null}
      </div>
    </Card>
  );
}

function ConnectionCard({
  conn,
  programName,
  workspaces,
  display,
  callerUserId,
  rowKey,
  gateOpen,
  onOpenDialog,
  onRowAction,
  onDismissSecret,
}: {
  readonly conn: ChannelConnectionRecord;
  readonly programName: string;
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly display: DisplayIndex;
  readonly callerUserId: string;
  readonly rowKey: ChannelSecret | undefined;
  readonly gateOpen: boolean;
  readonly onOpenDialog: (target: BasisTarget) => void;
  readonly onRowAction: (target: BasisTarget) => void;
  readonly onDismissSecret: (id: string) => void;
}) {
  const dupBadge = display.connectionBadges.get(conn.id) ?? null;
  const ownerWsBadge =
    conn.owner.kind === 'workspace' ? (display.workspaceBadges.get(conn.owner.id) ?? null) : null;
  const menuLabel = dupBadge
    ? `Connection actions for ${conn.name} (${dupBadge})`
    : `Connection actions for ${conn.name}`;

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-fg-strong">{conn.name}</span>
            {dupBadge ? <Tag>{dupBadge}</Tag> : null}
            <Tag>{programName}</Tag>
            <Tag>{formatOwnerLabel(conn.owner, workspaces, callerUserId)}</Tag>
            {ownerWsBadge ? <Tag>{ownerWsBadge}</Tag> : null}
            <Tag>{formatConnectionDirection(conn.input)}</Tag>
            <StatusLight
              size="sm"
              tone={!conn.enabled ? 'neutral' : conn.ready ? 'positive' : 'notice'}
            >
              {!conn.enabled ? 'Disabled' : conn.ready ? 'Ready' : 'Not ready'}
            </StatusLight>
          </div>
          {conn.canManage ? (
            <Menu
              icon="more"
              label={menuLabel}
              onAction={(key) => {
                if (key === 'edit')
                  onOpenDialog({ kind: 'edit-connection', connectionId: conn.id });
                else if (key === 'retry')
                  onRowAction({ kind: 'retry-connection', connectionId: conn.id });
                else if (key === 'replace-key')
                  onOpenDialog({ kind: 'replace-key', connectionId: conn.id });
                else if (key === 'account-change')
                  onOpenDialog({ kind: 'declare-account-change', connectionId: conn.id });
                else if (key === 'remove')
                  onOpenDialog({ kind: 'remove-connection', connectionId: conn.id });
              }}
              items={[
                { id: 'edit', label: 'Edit settings', isDisabled: !gateOpen },
                { id: 'retry', label: 'Try again', isDisabled: !gateOpen },
                ...(conn.program === 'own'
                  ? [{ id: 'replace-key', label: 'Replace key', isDisabled: !gateOpen }]
                  : []),
                { id: 'account-change', label: 'Declare account change', isDisabled: !gateOpen },
                { id: 'remove', label: 'Remove connection', isDisabled: !gateOpen },
              ]}
            />
          ) : null}
        </div>
        {conn.account ? <p className="text-xs text-fg-muted">Account: {conn.account}</p> : null}
        {conn.problem ? <InlineAlert variant="notice" message={conn.problem} /> : null}
        {conn.lastRequestAt ? (
          <p className="text-xs text-fg-muted">
            Last activity: {formatChannelTimestamp(conn.lastRequestAt)}
          </p>
        ) : null}
        {rowKey ? (
          <RowSecretPanel secret={rowKey} onDone={() => onDismissSecret(rowKey.id)} />
        ) : null}
      </div>
    </Card>
  );
}

/** Current person's inbox channels and connections, keyed by sign-in generation and user ID. */
export function MyChannelsScreen() {
  const identity = useAccountIdentity();
  const admission = useAccountAdmission({ enabled: false });
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : undefined;
  const generation = accountGeneration();
  const workspaces = useMemo<readonly ChannelWorkspaceOption[]>(
    () =>
      admission.data?.items.map((item) => ({ id: item.workspace.id, name: item.workspace.name })) ??
      [],
    [admission.data]
  );

  if (identity.isError) {
    return (
      <Page>
        <PageHeader title="My channels" subtitle={SUBTITLE} />
        {isUnauthorized(identity.error) ? (
          <EmptyState
            icon="key"
            title="Sign in required"
            hint="Sign in to view and manage your channels."
          />
        ) : isObservedAccessDenied(identity.error) ? (
          <EmptyState
            icon="key"
            title="Access denied"
            hint="Your account does not have permission to view channels."
          />
        ) : (
          <InlineAlert
            message="Could not verify your account."
            onRetry={() => void identity.refetch()}
          />
        )}
      </Page>
    );
  }
  if (!caller) {
    return (
      <Page>
        <PageHeader title="My channels" subtitle={SUBTITLE} />
        <Skeleton lines={5} />
      </Page>
    );
  }
  return (
    <MyChannelsContent
      key={`${generation}:${caller.userId}`}
      callerUserId={caller.userId}
      generation={generation}
      workspaces={workspaces}
    />
  );
}

function MyChannelsContent({
  callerUserId,
  generation,
  workspaces,
}: {
  readonly callerUserId: string;
  readonly generation: number;
  readonly workspaces: readonly ChannelWorkspaceOption[];
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const connection = useConnection();

  const scopeKey = `${generation}:${callerUserId}`;
  const listQueryKey = useMemo(
    () => [...accountChannelsKey, 'mine', generation, callerUserId] as const,
    [generation, callerUserId]
  );
  const pageMutationKey = useMemo(
    () => [...accountChannelsKey, 'op', generation, callerUserId] as const,
    [generation, callerUserId]
  );
  const closeMutationKey = useMemo(
    () => [...accountChannelsKey, 'close', generation, callerUserId] as const,
    [generation, callerUserId]
  );

  const [draft, setDraft] = useState<PageDraft | null>(null);
  const [secrets, setSecrets] = useState<readonly ChannelSecret[]>([]);
  const [notice, setNotice] = useState<{
    readonly tone: 'positive' | 'notice' | 'negative';
    readonly text: string;
  } | null>(null);

  const pageRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const pendingActionRef = useRef<PendingAction | null>(null);
  const pendingCloseRef = useRef<PendingAction | null>(null);
  const secretSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const listInvalidated = useQueryInvalidated(listQueryKey);
  const opMutatingCount = useIsMutating({ mutationKey: pageMutationKey });
  const closeMutatingCount = useIsMutating({ mutationKey: closeMutationKey });
  const isMutating = opMutatingCount > 0 || closeMutatingCount > 0;
  const offline =
    connection.posture === 'offline' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);

  const list = useObservedQuery<ChannelListSnapshot>(
    {
      queryKey: listQueryKey,
      retry: false,
      queryFn: async ({ signal }) => {
        const startedSeq = nextSyncSeq();
        const inventory = await client.operations['channel.list']({}, { signal });
        signal.throwIfAborted();
        if (generation !== accountGeneration())
          throw new DOMException('Account changed during read.', 'AbortError');
        if (hasForeignPersonalOwner(inventory, callerUserId))
          throw new ApiCallError(403, 'Access denied');
        return { inventory, startedSeq };
      },
      refetchInterval: (q) =>
        q.state.data &&
        !q.state.error &&
        !q.state.isInvalidated &&
        q.state.data.inventory.channels.some((c) => c.state === 'waiting')
          ? WAITING_POLL_MS
          : false,
    },
    { staleAfterMs: LIST_STALE_AFTER_MS, scope: { kind: 'user' } }
  );

  const inventory = list.kind === 'observed' ? list.data.inventory : null;
  const display = useMemo(
    () => (inventory ? buildDisplayIndex(inventory, workspaces) : null),
    [inventory, workspaces]
  );
  const currentDraftBasis = useMemo(
    () =>
      draft && inventory && display
        ? computeBasis(draft.target, inventory, workspaces, display, callerUserId)
        : null,
    [draft, inventory, workspaces, display, callerUserId]
  );

  useEffect(() => {
    if (list.kind === 'denied') {
      setSecrets([]);
      setDraft(null);
    } else if (list.kind === 'observed' && !list.retained) {
      setSecrets((current) => reconcileSecrets(current, list.data));
    }
  }, [list]);

  useEffect(() => {
    if (draft && draft.code.length > 0 && currentDraftBasis !== draft.basis) {
      setDraft((current) => (current ? { ...current, code: '' } : null));
    }
  }, [draft, currentDraftBasis]);

  const gateOpen =
    !offline &&
    !isMutating &&
    !listInvalidated &&
    list.kind === 'observed' &&
    !list.retained &&
    list.data.startedSeq > latestSettledSeq(queryClient, scopeKey);

  const closeDraft = () => {
    setDraft(null);
    queueMicrotask(() => {
      if (!mountedRef.current) return;
      const active = document.activeElement;
      if (!active || active === document.body || !document.contains(active)) {
        const heading = pageRef.current?.querySelector('h1');
        if (heading instanceof HTMLElement) {
          heading.tabIndex = -1;
          heading.focus();
        }
      }
    });
  };

  async function executePending(ref: { current: PendingAction | null }): Promise<void> {
    const action = ref.current;
    ref.current = null;
    if (!action) return;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new DOMException('Request timed out.', 'TimeoutError');
        controller.abort(err);
        reject(err);
      }, OPERATION_TIMEOUT_MS);
    });

    try {
      const outcome = await Promise.race([action.run(controller.signal), timeout]);
      if (action.startedGeneration !== accountGeneration()) return;
      const settledAt = recordOperationSettled(queryClient, scopeKey);
      if (mountedRef.current && action.startedGeneration === accountGeneration()) {
        const state = queryClient.getQueryState<ChannelListSnapshot>(listQueryKey);
        const denied = state?.status === 'error' && isObservedAccessDenied(state.error);
        if (outcome.secret && !denied) {
          secretSeqRef.current += 1;
          const nextSecret: ChannelSecret = {
            ...outcome.secret,
            id: `sec_${secretSeqRef.current}`,
            afterSeq: settledAt,
            visible: false,
          };
          setSecrets((current) => [...current, nextSecret]);
        }
        if (action.fromDialog) closeDraft();
        if (!denied) setNotice({ tone: 'positive', text: outcome.notice });
      }
    } catch (error) {
      if (action.startedGeneration !== accountGeneration()) return;
      recordOperationSettled(queryClient, scopeKey);
      if (mountedRef.current && action.startedGeneration === accountGeneration()) {
        const refusal = isDefiniteRefusal(error);
        const message = refusal
          ? formatRefusalMessage(error)
          : "Couldn't confirm whether this completed. Check the current list before trying again.";
        if (action.fromDialog) {
          setDraft((cur) =>
            cur ? { ...cur, code: '', error: message, unknownOutcome: !refusal } : null
          );
        } else {
          setNotice({ tone: refusal ? 'negative' : 'notice', text: message });
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (action.startedGeneration === accountGeneration()) {
        await queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
        void queryClient.invalidateQueries({ queryKey: listQueryKey, exact: true });
      }
    }
  }

  const opMutation = useMutation<void, Error, { readonly op: BasisTarget['kind'] }>({
    mutationKey: pageMutationKey,
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    mutationFn: () => executePending(pendingActionRef),
  });
  const closeMutation = useMutation<void, Error, { readonly op: 'close-channel' }>({
    mutationKey: closeMutationKey,
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    mutationFn: () => executePending(pendingCloseRef),
  });

  /** The ONLY caller of mutating operations on this page. */
  function send(target: BasisTarget, expectedBasis: string, fromDialog: boolean): void {
    const isClose = target.kind === 'close-channel';
    if (offline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      const msg =
        'You are offline. Actions, including closing a channel, are paused until you reconnect.';
      if (fromDialog) setDraft((cur) => (cur ? { ...cur, error: msg } : null));
      else setNotice({ tone: 'notice', text: msg });
      return;
    }

    const state = queryClient.getQueryState<ChannelListSnapshot>(listQueryKey);
    const live = state?.data;
    if (!live) return;

    if (!isClose) {
      const locked =
        queryClient.isMutating({ mutationKey: pageMutationKey }) > 0 ||
        queryClient.isMutating({ mutationKey: closeMutationKey }) > 0 ||
        state?.isInvalidated === true ||
        state?.status !== 'success' ||
        live.startedSeq <= latestSettledSeq(queryClient, scopeKey);
      if (locked) return;
    } else if (queryClient.isMutating({ mutationKey: closeMutationKey }) > 0) {
      return;
    }

    const liveBasis = computeBasis(
      target,
      live.inventory,
      workspaces,
      buildDisplayIndex(live.inventory, workspaces),
      callerUserId
    );
    if (liveBasis === null || liveBasis !== expectedBasis) {
      if (fromDialog) setDraft((cur) => (cur ? { ...cur, code: '' } : null));
      else
        setNotice({
          tone: 'notice',
          text: 'This changed while you were looking. Review the updated list and try again.',
        });
      return;
    }

    const built = buildOperationRunner(client, live.inventory, target, fromDialog ? draft : null);
    if (!built) return;
    if (built.replacesKeyForConnectionId) {
      const connId = built.replacesKeyForConnectionId;
      setSecrets((cur) => cur.filter((s) => !(s.kind === 'key' && s.connectionId === connId)));
    }
    setNotice(null);
    if (fromDialog)
      setDraft((cur) => (cur ? { ...cur, error: null, unknownOutcome: false } : null));

    const action: PendingAction = { run: built.run, startedGeneration: generation, fromDialog };
    if (isClose) {
      pendingCloseRef.current = action;
      closeMutation.mutate({ op: 'close-channel' });
    } else {
      pendingActionRef.current = action;
      opMutation.mutate({ op: target.kind });
    }
  }

  function openDialog(target: BasisTarget) {
    if (!inventory || !display) return;
    const basis = computeBasis(target, inventory, workspaces, display, callerUserId);
    if (basis === null) return;
    setNotice(null);
    setDraft(createInitialDraft(target, basis, inventory));
  }

  function handleReviewAgain() {
    if (!draft || !inventory || !display) return;
    const nextBasis = computeBasis(draft.target, inventory, workspaces, display, callerUserId);
    if (nextBasis === null) {
      setDraft((cur) => (cur ? { ...cur, code: '' } : null));
      return;
    }
    setDraft((cur) => {
      if (!cur) return null;
      let connectionId = cur.connectionId;
      let ownerKey = cur.ownerKey;
      if (cur.target.kind === 'open-channel') {
        if (
          !inventory.connections.some(
            (c) => c.id === cur.connectionId && c.enabled && c.ready && c.input !== null
          )
        ) {
          connectionId = '';
        }
      } else if (cur.target.kind === 'move-channel') {
        const moveChId = cur.target.channelId;
        const ch = inventory.channels.find((item) => item.id === moveChId);
        const ok =
          ch?.inside.kind === 'inbox' &&
          inventory.connections.some(
            (c) =>
              c.id === cur.connectionId &&
              isConnectionCompatibleForInbox(
                c,
                ch.inside as Extract<ChannelInsideTarget, { kind: 'inbox' }>
              )
          );
        if (!ok || (ch && ch.connection !== cur.connectionId)) connectionId = '';
      } else if (
        cur.target.kind === 'add-connection' &&
        !resolveOwnerByKey(cur.ownerKey, inventory.connectionOwners)
      ) {
        ownerKey = '';
      }
      return {
        ...cur,
        basis: nextBasis,
        connectionId,
        ownerKey,
        code: '',
        error: null,
        unknownOutcome: false,
      };
    });
  }

  const runRowAction = (target: BasisTarget) => {
    if (!inventory || !display) return;
    const basis = computeBasis(target, inventory, workspaces, display, callerUserId);
    if (basis !== null) send(target, basis, false);
  };

  const refreshList = () => {
    void list.refetch();
  };

  if (list.kind === 'loading') {
    return (
      <div ref={pageRef}>
        <Page>
          <PageHeader title="My channels" subtitle={SUBTITLE} />
          <Skeleton lines={5} />
        </Page>
      </div>
    );
  }
  if (list.kind === 'denied') {
    return (
      <div ref={pageRef}>
        <Page>
          <PageHeader title="My channels" subtitle={SUBTITLE} />
          <EmptyState
            icon="key"
            title={isUnauthorized(list.error) ? 'Sign in required' : 'Access denied'}
            hint={
              isUnauthorized(list.error)
                ? 'Sign in to view and manage your channels.'
                : 'Your account does not have permission to view channels.'
            }
          />
        </Page>
      </div>
    );
  }
  if (list.kind === 'failed' || !inventory || !display) {
    return (
      <div ref={pageRef}>
        <Page>
          <PageHeader title="My channels" subtitle={SUBTITLE} />
          <InlineAlert message="Could not load your channels." onRetry={refreshList} />
        </Page>
      </div>
    );
  }

  const readyConnections = inventory.connections.filter(
    (c) => c.enabled && c.ready && c.input !== null
  );
  const canAddConnection =
    inventory.connectionOwners.length > 0 &&
    inventory.programs.some((p) => !programRequiresSetup(p));
  const hasWaitingSecrets = secrets.some((s) => !s.visible);
  const programName = (id: string) => inventory.programs.find((p) => p.id === id)?.name ?? id;
  const dismissSecret = (id: string) => setSecrets((cur) => cur.filter((s) => s.id !== id));

  return (
    <div ref={pageRef}>
      <Page>
        <PageHeader
          title="My channels"
          subtitle={SUBTITLE}
          actions={
            <>
              <ActionButton isDisabled={list.isFetching || offline} onPress={refreshList}>
                Refresh
              </ActionButton>
              <Button
                variant="secondary"
                isDisabled={!gateOpen || !canAddConnection}
                onPress={() => openDialog({ kind: 'add-connection' })}
              >
                Add connection
              </Button>
              <Button
                variant="primary"
                isDisabled={!gateOpen || readyConnections.length === 0}
                onPress={() => openDialog({ kind: 'open-channel' })}
              >
                Open channel
              </Button>
            </>
          }
        />

        <div className="flex flex-col gap-3">
          <ObservedState
            observedAt={list.observedAt}
            staleAfterMs={LIST_STALE_AFTER_MS}
            retained={list.retained}
          />
          {offline ? (
            <InlineAlert
              variant="notice"
              message="You are offline. Actions, including closing a channel, are paused until you reconnect."
            />
          ) : hasWaitingSecrets && list.retained ? (
            <InlineAlert
              variant="notice"
              message="Could not confirm the latest list yet. Try again to check your new key or code and restore actions."
              onRetry={refreshList}
            />
          ) : hasWaitingSecrets ? (
            <InlineAlert
              variant="informative"
              message="Checking the latest list before showing your new key or code…"
            />
          ) : !gateOpen && !isMutating ? (
            <InlineAlert
              variant="notice"
              message={
                list.retained
                  ? 'Could not refresh your channels. Actions except closing a channel are paused until a fresh list loads.'
                  : 'Refreshing your channels. Actions except closing a channel resume once the latest list loads.'
              }
              onRetry={refreshList}
            />
          ) : null}
          {notice ? (
            <InlineAlert
              variant={notice.tone}
              message={notice.text}
              action={
                <Button variant="secondary" size="sm" onPress={() => setNotice(null)}>
                  Dismiss
                </Button>
              }
            />
          ) : null}
        </div>

        <section className="flex flex-col gap-3" aria-labelledby="my-channels-heading">
          <h2 id="my-channels-heading" className="text-sm font-bold text-fg-strong">
            Channels
          </h2>
          {inventory.channels.length === 0 ? (
            <EmptyState
              icon="chat"
              title="No channels yet"
              hint={
                readyConnections.length > 0
                  ? 'Open a channel to deliver your OpenKit inbox to a ready connection.'
                  : 'Add a connection and wait until it shows Ready, then open a channel.'
              }
              action={
                readyConnections.length > 0 ? (
                  <Button
                    variant="primary"
                    isDisabled={!gateOpen}
                    onPress={() => openDialog({ kind: 'open-channel' })}
                  >
                    Open channel
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="flex flex-col gap-3">
              {inventory.channels.map((ch) => (
                <ChannelCard
                  key={ch.id}
                  ch={ch}
                  conn={inventory.connections.find((c) => c.id === ch.connection)}
                  workspaces={workspaces}
                  display={display}
                  rowCode={secrets.find(
                    (s) => s.visible && s.kind === 'code' && s.channelId === ch.id
                  )}
                  gateOpen={gateOpen}
                  offline={offline}
                  onOpenDialog={openDialog}
                  onRowAction={runRowAction}
                  onDismissSecret={dismissSecret}
                />
              ))}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-3" aria-labelledby="my-connections-heading">
          <h2 id="my-connections-heading" className="text-sm font-bold text-fg-strong">
            Connections
          </h2>
          {inventory.connections.length === 0 ? (
            <EmptyState
              icon="connect"
              title="No connections yet"
              hint="Add a connection for your own program to link an outside account to your inbox."
              action={
                canAddConnection ? (
                  <Button
                    variant="primary"
                    isDisabled={!gateOpen}
                    onPress={() => openDialog({ kind: 'add-connection' })}
                  >
                    Add connection
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="flex flex-col gap-3">
              {inventory.connections.map((conn) => (
                <ConnectionCard
                  key={conn.id}
                  conn={conn}
                  programName={programName(conn.program)}
                  workspaces={workspaces}
                  display={display}
                  callerUserId={callerUserId}
                  rowKey={secrets.find(
                    (s) => s.visible && s.kind === 'key' && s.connectionId === conn.id
                  )}
                  gateOpen={gateOpen}
                  onOpenDialog={openDialog}
                  onRowAction={runRowAction}
                  onDismissSecret={dismissSecret}
                />
              ))}
            </div>
          )}
        </section>

        {draft ? (
          <MyChannelsDialog
            draft={draft}
            currentBasis={currentDraftBasis}
            inventory={inventory}
            workspaces={workspaces}
            display={display}
            callerUserId={callerUserId}
            gateOpen={gateOpen}
            offline={offline}
            submitting={draft.target.kind === 'close-channel' ? closeMutatingCount > 0 : isMutating}
            refreshingList={list.isFetching}
            onChange={(patch) =>
              setDraft((cur) =>
                cur ? { ...cur, ...patch, error: cur.unknownOutcome ? cur.error : null } : null
              )
            }
            onReviewAgain={handleReviewAgain}
            onRefreshList={refreshList}
            onCancel={closeDraft}
            onSubmit={() => {
              if (draft) send(draft.target, draft.basis, true);
            }}
          />
        ) : null}
      </Page>
    </div>
  );
}
