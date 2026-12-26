import { ApiCallError } from '@openkit/core-client';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  ActionGroup,
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  ListRow,
  Menu,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  Tag,
  TextField,
  useObservedQuery,
} from '../../primitives';
import { accountGeneration } from '../account/generation';
import {
  accountAdmissionKey,
  accountChannelsKey,
  useAccountAdmission,
  useAccountIdentity,
} from '../account/session';
import {
  type ChannelDialogMode,
  ChannelFormDialog,
  type ConfirmChannelDangerAction,
  ConfirmDangerDialog,
  type ConnectionDialogMode,
  ConnectionFormDialog,
  OneTimeSecretDialog,
} from './MyChannelsDialogs';
import {
  buildConnectionLabels,
  buildThreadLabels,
  buildWorkspaceLabels,
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelInventory,
  type ChannelOneTimeSecret,
  type ChannelOutsideEnd,
  type ChannelProgramRecord,
  type ChannelRecord,
  type ChannelThreadOption,
  type ChannelWorkspaceOption,
  challengeDraftKey,
  describeChannelActionError,
  describeChannelStatus,
  describeConnectionStatus,
  formatChannelTime,
  formatConnectionDirection,
  formatConnectionOwner,
  formatInsideTarget,
  formatOutsideEnd,
  isChannelExpiringSoon,
  isUncertainActionError,
  programRequiresVaultSetup,
} from './my-channels-model';

const MY_CHANNELS_SUBTITLE =
  'Connect your OpenKit inbox or an agent to chat apps and external programs. Approvals and decisions always stay in OpenKit.';

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiCallError && error.status === 401;
}

/**
 * Current person's channels and connections (DESIGN.md §9.11–9.15, §12–13).
 *
 * All displayed inventory, picker reads, in-flight requests, one-time keys/codes, and typed code
 * drafts belong strictly to one verified account and one live challenge. Changing accounts or
 * losing authorization immediately discards prior state and late replies.
 */
export function MyChannelsScreen() {
  const queries = useQueryClient();
  const identity = useAccountIdentity();
  const admission = useAccountAdmission({ enabled: false });
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : undefined;
  const generation = accountGeneration();

  const workspaces: ChannelWorkspaceOption[] = useMemo(
    () =>
      admission.data?.items.map(({ workspace }) => ({
        id: workspace.id,
        name: workspace.name.trim(),
      })) ?? [],
    [admission.data]
  );

  // Drop cached channel/picker entries belonging to any other verified account or generation.
  useEffect(() => {
    const activeUserId = caller?.userId;
    for (const query of queries.getQueryCache().findAll({ queryKey: accountChannelsKey })) {
      const key = query.queryKey;
      const matchesCurrent =
        activeUserId !== undefined && key[3] === generation && key[4] === activeUserId;
      if (!matchesCurrent) {
        void queries.cancelQueries({ queryKey: key, exact: true });
        queries.removeQueries({ queryKey: key, exact: true });
      }
    }
  }, [queries, generation, caller?.userId]);

  useEffect(() => {
    if (identity.isError && isUnauthorizedError(identity.error)) {
      void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
    }
  }, [identity.isError, identity.error, queries]);

  if (identity.isError) {
    const signedOut = isUnauthorizedError(identity.error);
    return (
      <Page>
        <PageHeader eyebrow="User" title="My channels" subtitle={MY_CHANNELS_SUBTITLE} />
        {signedOut ? (
          <EmptyState
            icon="key"
            title="Sign in required"
            hint="Sign in again to view and manage your channels."
            action={
              <Button
                variant="secondary"
                onPress={() => {
                  void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
                  void identity.refetch();
                }}
              >
                Try again
              </Button>
            }
          />
        ) : isObservedAccessDenied(identity.error) ? (
          <EmptyState
            icon="key"
            title="Access denied"
            hint="My channels requires your current signed-in account."
            action={
              <Button variant="secondary" onPress={() => void identity.refetch()}>
                Try again
              </Button>
            }
          />
        ) : (
          <InlineAlert
            message="Could not verify your signed-in account."
            onRetry={() => void identity.refetch()}
          />
        )}
      </Page>
    );
  }

  if (!caller) {
    return (
      <Page>
        <PageHeader eyebrow="User" title="My channels" subtitle={MY_CHANNELS_SUBTITLE} />
        <Skeleton lines={5} />
      </Page>
    );
  }

  return (
    <MyChannelsContent
      key={`${generation}:${caller.userId}`}
      generation={generation}
      callerUserId={caller.userId}
      workspaces={workspaces}
    />
  );
}

interface ScopedCodeDraft {
  readonly challengeKey: string;
  readonly value: string;
}

function MyChannelsContent({
  generation,
  callerUserId,
  workspaces,
}: {
  readonly generation: number;
  readonly callerUserId: string;
  readonly workspaces: readonly ChannelWorkspaceOption[];
}) {
  const client = useCoreClient();
  const queries = useQueryClient();
  const { failed: disconnected } = useConnection();

  const channelInventoryKey = useMemo(
    () => [...accountChannelsKey, 'list', generation, callerUserId] as const,
    [generation, callerUserId]
  );

  const inventory = useObservedQuery<ChannelInventory>(
    {
      queryKey: channelInventoryKey,
      queryFn: ({ signal }) => client.operations['channel.list']({}, { signal }),
      retry: false,
    },
    {
      scope: { kind: 'user' },
      staleAfterMs: 5 * 60_000,
    }
  );

  // Guard against stale async replies after unmount, denial, or concurrent submissions.
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inventoryKindRef = useRef(inventory.kind);
  inventoryKindRef.current = inventory.kind;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const [busy, setBusy] = useState(false);
  const [checkingList, setCheckingList] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [listCheckNotice, setListCheckNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [uncertainDialogError, setUncertainDialogError] = useState<string | null>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<ChannelOneTimeSecret | null>(null);
  const [channelDialog, setChannelDialog] = useState<ChannelDialogMode | null>(null);
  const [connectionDialog, setConnectionDialog] = useState<ConnectionDialogMode | null>(null);
  const [dangerDialog, setDangerDialog] = useState<ConfirmChannelDangerAction | null>(null);
  // Outgoing confirmation code drafts stay strictly in local state and are bound to one live challenge.
  const [codeDrafts, setCodeDrafts] = useState<Record<string, ScopedCodeDraft>>({});
  const [localChallengeSeq, setLocalChallengeSeq] = useState<Record<string, number>>({});

  const data = inventory.kind === 'observed' ? inventory.data : undefined;
  const hasCurrentAuthority = inventory.kind === 'observed' && !inventory.retained;
  const channels = data?.channels ?? [];
  const connections = data?.connections ?? [];
  const programs = data?.programs ?? [];
  const connectionOwners = hasCurrentAuthority ? (data?.connectionOwners ?? []) : [];

  const deniedError = inventory.kind === 'denied' ? inventory.error : null;

  // Invalidate every in-flight action and wipe all secrets/drafts/dialogs on authority denial.
  useEffect(() => {
    if (inventory.kind === 'denied') {
      requestSeqRef.current += 1;
      setBusy(false);
      setCheckingList(false);
      setStatusNotice(null);
      setListCheckNotice(null);
      setActionError(null);
      setDialogError(null);
      setUncertainDialogError(null);
      setOneTimeSecret(null);
      setCodeDrafts({});
      setChannelDialog(null);
      setConnectionDialog(null);
      setDangerDialog(null);
      if (isUnauthorizedError(deniedError)) {
        void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      }
    }
  }, [inventory.kind, deniedError, queries]);

  // Retained observations do not prove current management rights: close open management dialogs.
  useEffect(() => {
    if (!hasCurrentAuthority) {
      setConnectionDialog(null);
      setDangerDialog((current) => (current && current.kind !== 'close-channel' ? null : current));
    }
  }, [hasCurrentAuthority]);

  // Drop any outgoing code draft as soon as its live challenge ends, changes, or disappears.
  useEffect(() => {
    if (inventory.kind !== 'observed') {
      setCodeDrafts((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const validKeyByChannel = new Map<string, string>();
    for (const channel of channels) {
      const key = challengeDraftKey(channel, localChallengeSeq[channel.id] ?? 0);
      if (key) validKeyByChannel.set(channel.id, key);
    }
    setCodeDrafts((prev) => {
      let changed = false;
      const next: Record<string, ScopedCodeDraft> = {};
      for (const [channelId, draft] of Object.entries(prev)) {
        if (validKeyByChannel.get(channelId) === draft.challengeKey) {
          next[channelId] = draft;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [inventory.kind, channels, localChallengeSeq]);

  // Resolve Thread titles for Agent Channels so every inside destination is recognizable.
  const agentWorkspaceIds = useMemo(() => {
    const unique = new Set<string>();
    for (const item of channels) {
      if (item.inside.kind === 'agent') unique.add(item.inside.workspace);
    }
    return [...unique].sort();
  }, [channels]);

  const channelThreadQueries = useQueries({
    queries: agentWorkspaceIds.map((workspaceId) => ({
      queryKey: [...accountChannelsKey, 'channel-threads', generation, callerUserId, workspaceId],
      enabled: inventory.kind === 'observed',
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.operations['thread.list']({ workspaceId }, { signal }),
      retry: false,
    })),
  });

  const channelThreads: ChannelThreadOption[] = [];
  for (const query of channelThreadQueries) {
    if (query.data?.items) {
      for (const item of query.data.items) {
        channelThreads.push({
          id: item.id,
          name: item.name,
          preview: item.preview,
          updatedAt: item.updatedAt,
        });
      }
    }
  }

  const workspaceLabels = useMemo(() => buildWorkspaceLabels(workspaces), [workspaces]);
  const threadLabels = buildThreadLabels(channelThreads);
  const connectionLabels = useMemo(
    () => buildConnectionLabels(connections, programs, workspaceLabels, callerUserId),
    [connections, programs, workspaceLabels, callerUserId]
  );

  const connectionById = new Map<string, ChannelConnectionRecord>(
    connections.map((item) => [item.id, item])
  );
  const programById = new Map<string, ChannelProgramRecord>(
    programs.map((item) => [item.id, item])
  );

  const readyConnections = connections.filter(
    (item) => item.enabled && item.ready && item.input !== null
  );
  const connectablePrograms = programs.filter((item) => !programRequiresVaultSetup(item));

  function bumpChallengeSeq(channelId: string) {
    setLocalChallengeSeq((prev) => ({ ...prev, [channelId]: (prev[channelId] ?? 0) + 1 }));
    setCodeDrafts((prev) => {
      if (!(channelId in prev)) return prev;
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
  }

  function closeDialogsAndResetErrors() {
    setChannelDialog(null);
    setConnectionDialog(null);
    setDangerDialog(null);
    setDialogError(null);
    setUncertainDialogError(null);
  }

  async function refreshInventory() {
    setActionError(null);
    setListCheckNotice(null);
    await queries.invalidateQueries({ queryKey: channelInventoryKey });
  }

  async function handleCheckCurrentListFromDialog() {
    if (checkingList || disconnected) return;
    setCheckingList(true);
    try {
      const result = await inventory.refetch();
      if (!mountedRef.current || inventoryKindRef.current === 'denied') return;
      if (result.isError) {
        setUncertainDialogError(
          'Could not refresh the current list yet. Try checking again before repeating this action.'
        );
        return;
      }
      closeDialogsAndResetErrors();
      setListCheckNotice(
        'List refreshed. Check whether your previous change is already shown before trying again.'
      );
    } finally {
      if (mountedRef.current) setCheckingList(false);
    }
  }

  async function runAction<T>(
    operation: () => Promise<T>,
    options: {
      readonly onSuccess: (result: T) => void;
      readonly fallbackError: string;
      readonly inDialog?: boolean;
      readonly nonIdempotent?: boolean;
    }
  ): Promise<boolean> {
    const isDeniedNow = () => inventoryKindRef.current === 'denied';
    if (busy || disconnected || isDeniedNow()) return false;
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setStatusNotice(null);
    setListCheckNotice(null);
    if (options.inDialog) {
      setDialogError(null);
      setUncertainDialogError(null);
    } else {
      setActionError(null);
    }

    try {
      const result = await operation();
      if (!mountedRef.current || requestSeqRef.current !== seq || isDeniedNow()) {
        return false;
      }
      options.onSuccess(result);
      await queries.invalidateQueries({ queryKey: channelInventoryKey });
      return true;
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq || isDeniedNow()) {
        return false;
      }
      if (isUnauthorizedError(error)) {
        void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      }
      const isUncertainDialogFailure =
        Boolean(options.inDialog && options.nonIdempotent) && isUncertainActionError(error);
      const message = describeChannelActionError(error, options.fallbackError);
      if (options.inDialog) {
        if (isUncertainDialogFailure) {
          setUncertainDialogError(
            "We couldn't confirm whether that change finished. Check the current list before trying again so you don't create a duplicate."
          );
        } else {
          setDialogError(message);
        }
      } else {
        setActionError(message);
      }
      if (!isObservedAccessDenied(error) && !isUncertainDialogFailure) {
        await queries.invalidateQueries({ queryKey: channelInventoryKey });
      }
      return false;
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false);
      }
    }
  }

  async function handleOpenChannel(input: {
    readonly connection: string;
    readonly inside: ChannelInsideTarget;
    readonly place?: string;
  }) {
    const connLabel = connectionLabels.get(input.connection) ?? 'your connection';
    await runAction(() => client.operations['channel.open'](input), {
      inDialog: true,
      nonIdempotent: true,
      fallbackError: 'Could not open this channel.',
      onSuccess: (result) => {
        closeDialogsAndResetErrors();
        if (result.code) {
          setOneTimeSecret({
            kind: 'channel-code',
            connectionName: connLabel,
            value: result.code,
          });
          setStatusNotice(`Confirmation started for ${connLabel}.`);
        } else {
          setStatusNotice(
            `Confirmation started through ${connLabel}. Once the code arrives at your destination, enter it below within 10 minutes.`
          );
        }
      },
    });
  }

  async function handleChangeInside(channelId: string, inside: ChannelInsideTarget) {
    await runAction(
      () =>
        client.operations['channel.update']({ id: channelId, change: { kind: 'inside', inside } }),
      {
        inDialog: true,
        fallbackError: 'Could not update the channel destination.',
        onSuccess: () => {
          closeDialogsAndResetErrors();
          setStatusNotice('Channel destination updated.');
        },
      }
    );
  }

  async function handleChangeOutside(channelId: string, connection: string, place?: string) {
    const connLabel = connectionLabels.get(connection) ?? 'your connection';
    // Invalidate any typed outgoing code draft immediately when restarting confirmation.
    bumpChallengeSeq(channelId);
    await runAction(
      () =>
        client.operations['channel.update']({
          id: channelId,
          change: {
            kind: 'outside',
            connection,
            ...(place ? { place } : {}),
          },
        }),
      {
        inDialog: true,
        nonIdempotent: true,
        fallbackError: 'Could not update the outside end of this channel.',
        onSuccess: (result) => {
          closeDialogsAndResetErrors();
          if (result.code) {
            setOneTimeSecret({
              kind: 'channel-code',
              connectionName: connLabel,
              value: result.code,
            });
          }
          setStatusNotice(`Confirmation restarted on ${connLabel}.`);
        },
      }
    );
  }

  async function handleSimpleChannelUpdate(
    channel: ChannelRecord,
    kind: 'pause' | 'resume' | 'renew'
  ) {
    await runAction(
      () => client.operations['channel.update']({ id: channel.id, change: { kind } }),
      {
        fallbackError: `Could not ${kind} this channel.`,
        onSuccess: () => {
          setStatusNotice(
            kind === 'pause'
              ? 'Channel paused.'
              : kind === 'resume'
                ? 'Channel resumed.'
                : 'Channel access renewed.'
          );
        },
      }
    );
  }

  async function handleRequestNewCode(channel: ChannelRecord) {
    const connection = connectionById.get(channel.connection);
    if (!connection?.ready) return;
    const connLabel = connectionLabels.get(channel.connection) ?? 'your connection';
    bumpChallengeSeq(channel.id);
    await runAction(
      () =>
        client.operations['channel.update']({
          id: channel.id,
          change: { kind: 'outside', connection: channel.connection },
        }),
      {
        fallbackError: 'Could not issue a new confirmation code.',
        onSuccess: (result) => {
          if (result.code) {
            setOneTimeSecret({
              kind: 'channel-code',
              connectionName: connLabel,
              value: result.code,
            });
          }
          setStatusNotice(`New confirmation code created for ${connLabel}.`);
        },
      }
    );
  }

  async function handleConfirmIncoming(channelId: string, seenOutside: ChannelOutsideEnd) {
    // Submit the exact { place, sender } that was displayed when the person pressed Confirm.
    const answer: ChannelOutsideEnd = { place: seenOutside.place, sender: seenOutside.sender };
    await runAction(() => client.operations['channel.confirm']({ id: channelId, answer }), {
      fallbackError: 'Could not confirm this channel.',
      onSuccess: () => {
        setStatusNotice('Channel confirmed and open.');
      },
    });
  }

  async function handleConfirmOutgoing(channel: ChannelRecord, activeChallengeKey: string) {
    const draft = codeDrafts[channel.id];
    if (!draft || draft.challengeKey !== activeChallengeKey) return;
    const code = draft.value.trim();
    if (!code) return;
    // Clear the code input from React state before awaiting the network call so it is not retained.
    setCodeDrafts((prev) => {
      const next = { ...prev };
      delete next[channel.id];
      return next;
    });
    await runAction(() => client.operations['channel.confirm']({ id: channel.id, answer: code }), {
      fallbackError: 'Could not confirm that code. Check it and try again.',
      onSuccess: () => {
        setStatusNotice('Channel confirmed and open.');
      },
    });
  }

  async function handleAddConnection(input: {
    readonly name: string;
    readonly owner: ChannelConnectionOwner;
    readonly program: string;
  }) {
    await runAction(
      () =>
        client.operations['channel.connection-add']({
          name: input.name,
          owner: input.owner,
          program: input.program,
          settings: {},
        }),
      {
        inDialog: true,
        nonIdempotent: true,
        fallbackError: 'Could not add this connection.',
        onSuccess: (result) => {
          closeDialogsAndResetErrors();
          if (result.key) {
            setOneTimeSecret({
              kind: 'connection-key',
              connectionName: result.connection.name,
              value: result.key,
            });
          }
          setStatusNotice(`Connection "${result.connection.name}" added.`);
        },
      }
    );
  }

  async function handleEditConnection(input: {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
  }) {
    await runAction(
      () =>
        client.operations['channel.connection-update']({
          id: input.id,
          change: {
            kind: 'settings',
            name: input.name,
            settings: {},
            enabled: input.enabled,
          },
        }),
      {
        inDialog: true,
        fallbackError: 'Could not save connection changes.',
        onSuccess: (result) => {
          closeDialogsAndResetErrors();
          setStatusNotice(`Connection "${result.connection.name}" updated.`);
        },
      }
    );
  }

  async function handleRetryConnection(connection: ChannelConnectionRecord) {
    await runAction(() => client.operations['channel.connection-retry']({ id: connection.id }), {
      fallbackError: 'Could not retry this connection.',
      onSuccess: () => {
        setStatusNotice(`Retried connection "${connection.name}".`);
      },
    });
  }

  async function handleConfirmDanger() {
    if (!dangerDialog) return;
    const current = dangerDialog;
    if (current.kind === 'close-channel') {
      bumpChallengeSeq(current.channel.id);
      await runAction(() => client.operations['channel.close']({ id: current.channel.id }), {
        inDialog: true,
        fallbackError: 'Could not close this channel.',
        onSuccess: () => {
          closeDialogsAndResetErrors();
          setStatusNotice('Channel closed and access revoked.');
        },
      });
      return;
    }
    if (current.kind === 'remove-connection') {
      await runAction(
        () => client.operations['channel.connection-remove']({ id: current.connection.id }),
        {
          inDialog: true,
          fallbackError: 'Could not remove this connection.',
          onSuccess: () => {
            closeDialogsAndResetErrors();
            setStatusNotice(`Connection "${current.connection.name}" removed.`);
          },
        }
      );
      return;
    }
    if (current.kind === 'rotate-key') {
      await runAction(
        () =>
          client.operations['channel.connection-update']({
            id: current.connection.id,
            change: { kind: 'key' },
          }),
        {
          inDialog: true,
          nonIdempotent: true,
          fallbackError: 'Could not replace the connection key.',
          onSuccess: (result) => {
            closeDialogsAndResetErrors();
            if (result.key) {
              setOneTimeSecret({
                kind: 'connection-key',
                connectionName: result.connection.name,
                value: result.key,
              });
            }
            setStatusNotice(`Replaced key for "${result.connection.name}".`);
          },
        }
      );
      return;
    }
    await runAction(
      () =>
        client.operations['channel.connection-update']({
          id: current.connection.id,
          change: { kind: 'account' },
        }),
      {
        inDialog: true,
        fallbackError: 'Could not record the account change.',
        onSuccess: (result) => {
          closeDialogsAndResetErrors();
          setStatusNotice(
            `Account change recorded for "${result.connection.name}". Channels on it now stop until confirmed again.`
          );
        },
      }
    );
  }

  const canOpenChannel =
    !disconnected && !busy && inventory.kind === 'observed' && readyConnections.length > 0;
  const canAddConnection =
    !disconnected &&
    !busy &&
    hasCurrentAuthority &&
    connectionOwners.length > 0 &&
    connectablePrograms.length > 0;

  return (
    <Page>
      <PageHeader
        eyebrow="User"
        title="My channels"
        subtitle={MY_CHANNELS_SUBTITLE}
        actions={
          <>
            <ActionButton isQuiet isDisabled={busy} onPress={() => void refreshInventory()}>
              Refresh
            </ActionButton>
            <Button
              variant="accent"
              isDisabled={!canOpenChannel}
              title={
                disconnected
                  ? 'Reconnect to open a channel.'
                  : connections.length === 0
                    ? 'Add a connection and start its program before opening a channel.'
                    : readyConnections.length === 0
                      ? 'Start a connection program and wait until it shows Ready before opening a channel.'
                      : undefined
              }
              onPress={() => {
                setDialogError(null);
                setUncertainDialogError(null);
                setChannelDialog({ kind: 'open' });
              }}
            >
              Open channel
            </Button>
          </>
        }
      />

      {disconnected ? (
        <StatusLight tone="notice">Disconnected. Changes are disabled.</StatusLight>
      ) : null}

      {statusNotice ? (
        <div role="status" aria-live="polite" className="text-sm font-bold text-fg-strong">
          {statusNotice}
        </div>
      ) : null}

      {listCheckNotice ? <InlineAlert variant="informative" message={listCheckNotice} /> : null}

      {actionError ? (
        <InlineAlert message={actionError} onRetry={() => void refreshInventory()} />
      ) : null}

      {inventory.kind === 'loading' ? (
        <Skeleton lines={5} />
      ) : inventory.kind === 'denied' ? (
        isUnauthorizedError(inventory.error) ? (
          <EmptyState
            icon="key"
            title="Sign in required"
            hint="Sign in again to view and manage your channels."
            action={
              <Button
                variant="secondary"
                onPress={() => {
                  setActionError(null);
                  void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
                  void inventory.refetch();
                }}
              >
                Try again
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon="key"
            title="Access denied"
            hint="My channels requires your current signed-in account."
            action={
              <Button
                variant="secondary"
                onPress={() => {
                  setActionError(null);
                  void inventory.refetch();
                }}
              >
                Try again
              </Button>
            }
          />
        )
      ) : inventory.kind === 'failed' ? (
        <InlineAlert
          message="Could not load your channels."
          onRetry={() => void inventory.refetch()}
        />
      ) : (
        <>
          {inventory.retained ? (
            <InlineAlert
              variant="notice"
              message="Could not refresh your channels. Previous values stay visible below; connection management is disabled until the list refreshes."
              onRetry={() => void inventory.refetch()}
            />
          ) : null}

          <ObservedState
            observedAt={inventory.observedAt}
            retained={inventory.retained}
            staleAfterMs={5 * 60_000}
          />

          <section className="flex flex-col gap-3" aria-labelledby="my-channels-heading">
            <h2 id="my-channels-heading" className="text-sm font-bold text-fg-strong">
              Your channels
            </h2>
            {channels.length === 0 ? (
              <EmptyState
                icon="chat"
                title="No channels yet"
                hint={
                  readyConnections.length > 0
                    ? 'Open a channel to receive notices or talk to an agent from outside OpenKit.'
                    : connections.length > 0
                      ? 'Start your connection program and wait until it shows Ready below, then open a channel.'
                      : 'Add a connection below, start its program until it shows Ready, then open a channel.'
                }
                action={
                  readyConnections.length > 0 ? (
                    <Button
                      variant="secondary"
                      isDisabled={disconnected || busy}
                      onPress={() => {
                        setDialogError(null);
                        setUncertainDialogError(null);
                        setChannelDialog({ kind: 'open' });
                      }}
                    >
                      Open channel
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="flex flex-col gap-3">
                {channels.map((channel) => {
                  const connection = connectionById.get(channel.connection);
                  const program = connection ? programById.get(connection.program) : undefined;
                  const status = describeChannelStatus(channel, connection);
                  const connectionLabel =
                    (connection ? connectionLabels.get(connection.id) : undefined) ??
                    'Unavailable connection';
                  const insideLabel = formatInsideTarget(
                    channel.inside,
                    workspaceLabels,
                    threadLabels
                  );
                  const outsideLabel = formatOutsideEnd(channel.outside);
                  const expiringSoon = isChannelExpiringSoon(channel.expiresAt);
                  const negotiatedInput = connection?.input ?? null;
                  const isSendOnly = negotiatedInput === false;
                  const isTwoWay = negotiatedInput === true;
                  const activeChallengeKey = challengeDraftKey(
                    channel,
                    localChallengeSeq[channel.id] ?? 0
                  );
                  const activeDraft =
                    activeChallengeKey &&
                    codeDrafts[channel.id]?.challengeKey === activeChallengeKey
                      ? codeDrafts[channel.id]!.value
                      : '';
                  const seenIncomingCandidate =
                    channel.state === 'waiting' && isTwoWay && channel.outside
                      ? { place: channel.outside.place, sender: channel.outside.sender }
                      : null;

                  return (
                    <Card key={channel.id} className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-fg-strong break-words">
                            {connectionLabel}
                          </h3>
                          {program ? <Tag>{program.name}</Tag> : null}
                          {connection ? (
                            <Tag>
                              {formatConnectionOwner(
                                connection.owner,
                                workspaceLabels,
                                callerUserId
                              )}
                            </Tag>
                          ) : null}
                        </div>
                        <StatusLight tone={status.tone}>{status.label}</StatusLight>
                      </div>

                      <p className="text-sm text-fg-muted break-words">{status.guidance}</p>

                      <dl className="grid grid-cols-1 gap-2 text-xs text-fg-muted min-[640px]:grid-cols-2">
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Inside OpenKit</dt>
                          <dd className="break-words">{insideLabel}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Outside place</dt>
                          <dd className="break-words">{outsideLabel}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Updated</dt>
                          <dd>{formatChannelTime(channel.since)}</dd>
                        </div>
                        {channel.expiresAt ? (
                          <div className="min-w-0">
                            <dt className="font-bold text-fg">Access expires</dt>
                            <dd>
                              {formatChannelTime(channel.expiresAt)}
                              {expiringSoon ? ' · Renew soon' : ''}
                            </dd>
                          </div>
                        ) : null}
                      </dl>

                      {channel.state === 'waiting' &&
                      isSendOnly &&
                      activeChallengeKey &&
                      channel.outside ? (
                        <div className="flex flex-wrap items-end gap-2">
                          <TextField
                            label="Confirmation code"
                            value={activeDraft}
                            onChange={(value) =>
                              setCodeDrafts((prev) => ({
                                ...prev,
                                [channel.id]: { challengeKey: activeChallengeKey, value },
                              }))
                            }
                            autoComplete="off"
                            placeholder="Enter code"
                            isDisabled={disconnected || busy}
                            className="min-w-0 flex-1"
                          />
                          <ActionButton
                            isDisabled={disconnected || busy || !activeDraft.trim()}
                            onPress={() => void handleConfirmOutgoing(channel, activeChallengeKey)}
                          >
                            Confirm code
                          </ActionButton>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator pt-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <ActionGroup aria-label={`Actions for ${connectionLabel}`}>
                            {seenIncomingCandidate ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() =>
                                  void handleConfirmIncoming(channel.id, seenIncomingCandidate)
                                }
                              >
                                Confirm account
                              </ActionButton>
                            ) : null}
                            {channel.state === 'waiting' &&
                            isTwoWay &&
                            !channel.outside &&
                            connection?.ready ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() => void handleRequestNewCode(channel)}
                              >
                                Request new code
                              </ActionButton>
                            ) : null}
                            {channel.state === 'waiting' &&
                            isSendOnly &&
                            !channel.outside &&
                            readyConnections.length > 0 ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() => {
                                  setDialogError(null);
                                  setUncertainDialogError(null);
                                  setChannelDialog({ kind: 'change-outside', channel });
                                }}
                              >
                                Start confirmation
                              </ActionButton>
                            ) : null}
                            {channel.state === 'open' ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() => void handleSimpleChannelUpdate(channel, 'pause')}
                              >
                                Pause
                              </ActionButton>
                            ) : null}
                            {channel.state === 'paused' ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() => void handleSimpleChannelUpdate(channel, 'resume')}
                              >
                                Resume
                              </ActionButton>
                            ) : null}
                            {channel.state !== 'waiting' && expiringSoon ? (
                              <ActionButton
                                isDisabled={disconnected || busy}
                                onPress={() => void handleSimpleChannelUpdate(channel, 'renew')}
                              >
                                Renew
                              </ActionButton>
                            ) : null}
                          </ActionGroup>
                          {seenIncomingCandidate ? (
                            <span className="text-xs text-fg-muted">
                              Accept only if this is you.
                            </span>
                          ) : null}
                        </div>

                        <Menu
                          icon="more"
                          label={`More actions for ${connectionLabel}`}
                          onAction={(key) => {
                            if (disconnected || busy) return;
                            const action = String(key);
                            setDialogError(null);
                            setUncertainDialogError(null);
                            if (action === 'renew') {
                              void handleSimpleChannelUpdate(channel, 'renew');
                            } else if (action === 'change-inside') {
                              setChannelDialog({ kind: 'change-inside', channel });
                            } else if (action === 'change-outside') {
                              setChannelDialog({ kind: 'change-outside', channel });
                            } else if (action === 'close') {
                              setDangerDialog({
                                kind: 'close-channel',
                                channel,
                                connectionLabel,
                                insideLabel,
                                outsideLabel,
                              });
                            }
                          }}
                          items={[
                            ...(channel.state !== 'waiting'
                              ? [
                                  {
                                    id: 'renew',
                                    label: 'Renew access',
                                    isDisabled: disconnected || busy,
                                  },
                                ]
                              : []),
                            {
                              id: 'change-inside',
                              label: 'Change destination',
                              isDisabled: disconnected || busy,
                            },
                            {
                              id: 'change-outside',
                              label: 'Change outside end',
                              isDisabled: disconnected || busy,
                            },
                            {
                              id: 'close',
                              label: 'Close channel',
                              isDisabled: disconnected || busy,
                            },
                          ]}
                        />
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="connections-heading">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="connections-heading" className="text-sm font-bold text-fg-strong">
                Connections
              </h2>
              <ActionButton
                isDisabled={!canAddConnection}
                title={
                  disconnected
                    ? 'Reconnect to add a connection.'
                    : !hasCurrentAuthority
                      ? 'Refresh your channels before adding a connection.'
                      : connectionOwners.length === 0
                        ? 'Your account does not have permission to add a connection.'
                        : connectablePrograms.length === 0
                          ? 'No connection program can be added from this page yet.'
                          : undefined
                }
                onPress={() => {
                  setDialogError(null);
                  setUncertainDialogError(null);
                  setConnectionDialog({ kind: 'add' });
                }}
              >
                Add connection
              </ActionButton>
            </div>

            {connections.length === 0 ? (
              <EmptyState
                icon="connect"
                title="No connections yet"
                hint={
                  canAddConnection
                    ? 'Add a connection to link your own program or chat app to OpenKit.'
                    : programs.length > 0 && connectablePrograms.length === 0
                      ? 'Available programs require credentials stored in the Vault and cannot be added from this page yet.'
                      : 'No connections are available for your account yet.'
                }
                action={
                  canAddConnection ? (
                    <Button
                      variant="secondary"
                      onPress={() => {
                        setDialogError(null);
                        setUncertainDialogError(null);
                        setConnectionDialog({ kind: 'add' });
                      }}
                    >
                      Add connection
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Card>
                {connections.map((connection) => {
                  const program = programById.get(connection.program);
                  const status = describeConnectionStatus(connection);
                  const connectionLabel = connectionLabels.get(connection.id) ?? connection.name;
                  const manageable = hasCurrentAuthority && connection.canManage;
                  const linkedCount = channels.filter(
                    (item) => item.connection === connection.id
                  ).length;
                  const supportsKeyReplace = connection.program === 'own';

                  return (
                    <ListRow
                      key={connection.id}
                      className="flex-wrap items-start justify-between gap-y-2"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-fg-strong break-words">
                            {connectionLabel}
                          </span>
                          <Tag>{program?.name ?? connection.program}</Tag>
                          <Tag>{formatConnectionDirection(connection.input)}</Tag>
                          <Tag>
                            {formatConnectionOwner(connection.owner, workspaceLabels, callerUserId)}
                          </Tag>
                          <StatusLight size="sm" tone={status.tone}>
                            {status.label}
                          </StatusLight>
                        </div>
                        <p className="text-xs text-fg-muted break-words">{status.guidance}</p>
                        {connection.lastRequestAt ? (
                          <p className="text-xs text-fg-muted">
                            Last activity: {formatChannelTime(connection.lastRequestAt)}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {connection.problem && manageable ? (
                          <ActionButton
                            size="sm"
                            isDisabled={disconnected || busy}
                            onPress={() => void handleRetryConnection(connection)}
                          >
                            Try again
                          </ActionButton>
                        ) : null}
                        {manageable ? (
                          <Menu
                            icon="more"
                            label={`Connection actions for ${connectionLabel}`}
                            onAction={(key) => {
                              if (disconnected || busy) return;
                              const action = String(key);
                              setDialogError(null);
                              setUncertainDialogError(null);
                              if (action === 'edit') {
                                setConnectionDialog({ kind: 'edit', connection });
                              } else if (action === 'rotate-key' && supportsKeyReplace) {
                                setDangerDialog({
                                  kind: 'rotate-key',
                                  connection,
                                  connectionLabel,
                                });
                              } else if (action === 'declare-account') {
                                setDangerDialog({
                                  kind: 'declare-account',
                                  connection,
                                  connectionLabel,
                                });
                              } else if (action === 'remove') {
                                setDangerDialog({
                                  kind: 'remove-connection',
                                  connection,
                                  connectionLabel,
                                  affectedChannelCount: linkedCount,
                                });
                              }
                            }}
                            items={[
                              {
                                id: 'edit',
                                label: 'Edit settings',
                                isDisabled: disconnected || busy,
                              },
                              ...(supportsKeyReplace
                                ? [
                                    {
                                      id: 'rotate-key',
                                      label: 'Replace key',
                                      isDisabled: disconnected || busy,
                                    },
                                  ]
                                : []),
                              {
                                id: 'declare-account',
                                label: 'Declare account change',
                                isDisabled: disconnected || busy,
                              },
                              {
                                id: 'remove',
                                label: 'Remove connection',
                                isDisabled: disconnected || busy,
                              },
                            ]}
                          />
                        ) : null}
                      </div>
                    </ListRow>
                  );
                })}
              </Card>
            )}
          </section>
        </>
      )}

      {oneTimeSecret ? (
        <OneTimeSecretDialog secret={oneTimeSecret} onClose={() => setOneTimeSecret(null)} />
      ) : null}

      {channelDialog ? (
        <ChannelFormDialog
          mode={channelDialog}
          generation={generation}
          callerUserId={callerUserId}
          connections={connections}
          programs={programs}
          workspaces={workspaces}
          workspaceLabels={workspaceLabels}
          connectionLabels={connectionLabels}
          disconnected={disconnected}
          busy={busy}
          checkingList={checkingList}
          error={dialogError}
          uncertainError={uncertainDialogError}
          onCheckCurrentList={handleCheckCurrentListFromDialog}
          onCancel={closeDialogsAndResetErrors}
          onSubmitOpen={handleOpenChannel}
          onSubmitInside={handleChangeInside}
          onSubmitOutside={handleChangeOutside}
        />
      ) : null}

      {connectionDialog && hasCurrentAuthority ? (
        <ConnectionFormDialog
          mode={connectionDialog}
          programs={programs}
          connectionOwners={connectionOwners}
          workspaceLabels={workspaceLabels}
          disconnected={disconnected}
          busy={busy}
          checkingList={checkingList}
          error={dialogError}
          uncertainError={uncertainDialogError}
          onCheckCurrentList={handleCheckCurrentListFromDialog}
          onCancel={closeDialogsAndResetErrors}
          onSubmitAdd={handleAddConnection}
          onSubmitEdit={handleEditConnection}
        />
      ) : null}

      {dangerDialog ? (
        <ConfirmDangerDialog
          action={dangerDialog}
          disconnected={disconnected}
          busy={busy}
          checkingList={checkingList}
          error={dialogError}
          uncertainError={uncertainDialogError}
          onCheckCurrentList={handleCheckCurrentListFromDialog}
          onCancel={closeDialogsAndResetErrors}
          onConfirm={handleConfirmDanger}
        />
      ) : null}
    </Page>
  );
}
