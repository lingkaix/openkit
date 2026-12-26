import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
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
  useAccountCredentials,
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
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelInventory,
  type ChannelOneTimeSecret,
  type ChannelProgramRecord,
  type ChannelRecord,
  type ChannelWorkspaceOption,
  canManageConnection,
  describeChannelActionError,
  describeChannelStatus,
  describeConnectionStatus,
  formatChannelTime,
  formatConnectionOwner,
  formatInsideTarget,
  formatOutsideEnd,
  isChannelExpiringSoon,
} from './my-channels-model';

const channelInventoryKey = [...accountChannelsKey, 'list'] as const;

/**
 * Current person's channels and connections (DESIGN.md §9.11–9.15, §12–13).
 *
 * One-time connection keys, one-time confirmation codes, and entered confirmation codes stay
 * strictly in local component state and are cleared on close, submit, denial, unmount, or account
 * switch; they never enter TanStack Query caches, storage, or URLs.
 */
export function MyChannelsScreen() {
  const identity = useAccountIdentity();
  const admission = useAccountAdmission({ enabled: false });
  const credentials = useAccountCredentials(true);
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : undefined;
  const workspaces: ChannelWorkspaceOption[] =
    admission.data?.items.map(({ workspace }) => ({
      id: workspace.id,
      name: workspace.name.trim() || 'Unnamed workspace',
    })) ?? [];
  const canManageServer = credentials.inventory.data?.canManageServerCredentials === true;
  const generation = accountGeneration();
  const [sessionScope, setSessionScope] = useState<{
    readonly epoch: number;
    readonly generation: number;
    readonly userId: string | undefined;
  }>({
    epoch: 0,
    generation,
    userId: caller?.userId,
  });

  if (sessionScope.generation !== generation) {
    setSessionScope({
      epoch: sessionScope.epoch + 1,
      generation,
      userId: caller?.userId,
    });
  } else if (
    sessionScope.userId !== undefined &&
    caller?.userId !== undefined &&
    sessionScope.userId !== caller.userId
  ) {
    setSessionScope({
      epoch: sessionScope.epoch + 1,
      generation,
      userId: caller.userId,
    });
  } else if (sessionScope.userId === undefined && caller?.userId !== undefined) {
    setSessionScope({
      epoch: sessionScope.epoch,
      generation,
      userId: caller.userId,
    });
  }

  return (
    <MyChannelsContent
      key={sessionScope.epoch}
      callerUserId={caller?.userId}
      workspaces={workspaces}
      canManageServer={canManageServer}
    />
  );
}

function MyChannelsContent({
  callerUserId,
  workspaces,
  canManageServer,
}: {
  readonly callerUserId: string | undefined;
  readonly workspaces: readonly ChannelWorkspaceOption[];
  readonly canManageServer: boolean;
}) {
  const client = useCoreClient();
  const queries = useQueryClient();
  const { failed: disconnected } = useConnection();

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

  // Guard against stale async responses after unmount or concurrent submissions.
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const [busy, setBusy] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<ChannelOneTimeSecret | null>(null);
  const [channelDialog, setChannelDialog] = useState<ChannelDialogMode | null>(null);
  const [connectionDialog, setConnectionDialog] = useState<ConnectionDialogMode | null>(null);
  const [dangerDialog, setDangerDialog] = useState<ConfirmChannelDangerAction | null>(null);
  // Outgoing confirmation code drafts stay strictly in local component state, keyed by channel ID.
  const [codeDrafts, setCodeDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (inventory.kind === 'denied') {
      setOneTimeSecret(null);
      setCodeDrafts({});
      setChannelDialog(null);
      setConnectionDialog(null);
      setDangerDialog(null);
    }
  }, [inventory.kind]);

  const data = inventory.kind === 'observed' ? inventory.data : undefined;
  const channels = data?.channels ?? [];
  const connections = data?.connections ?? [];
  const programs = data?.programs ?? [];
  const authorizedWorkspaceIds = new Set(workspaces.map((item) => item.id));

  const connectionById = new Map<string, ChannelConnectionRecord>(
    connections.map((item) => [item.id, item])
  );
  const programById = new Map<string, ChannelProgramRecord>(
    programs.map((item) => [item.id, item])
  );

  async function refreshInventory() {
    setActionError(null);
    await queries.invalidateQueries({ queryKey: channelInventoryKey });
  }

  async function runAction<T>(
    operation: () => Promise<T>,
    options: {
      readonly onSuccess: (result: T) => void;
      readonly fallbackError: string;
      readonly inDialog?: boolean;
    }
  ): Promise<boolean> {
    if (busy || disconnected) return false;
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setStatusNotice(null);
    if (options.inDialog) setDialogError(null);
    else setActionError(null);

    try {
      const result = await operation();
      if (!mountedRef.current || requestSeqRef.current !== seq) return false;
      options.onSuccess(result);
      await queries.invalidateQueries({ queryKey: channelInventoryKey });
      return true;
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return false;
      if (error instanceof ApiCallError && error.status === 401) {
        void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      }
      const message = describeChannelActionError(error, options.fallbackError);
      if (options.inDialog) setDialogError(message);
      else setActionError(message);
      if (!isObservedAccessDenied(error)) {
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
    const connName = connectionById.get(input.connection)?.name ?? 'your connection';
    await runAction(() => client.operations['channel.open'](input), {
      inDialog: true,
      fallbackError: 'Could not open this channel.',
      onSuccess: (result) => {
        setChannelDialog(null);
        setDialogError(null);
        if (result.code) {
          setOneTimeSecret({
            kind: 'channel-code',
            connectionName: connName,
            value: result.code,
          });
          setStatusNotice(`Confirmation started for ${connName}.`);
        } else {
          setStatusNotice(
            `Confirmation code sent through ${connName}. Enter the code below to finish.`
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
          setChannelDialog(null);
          setDialogError(null);
          setStatusNotice('Channel destination updated.');
        },
      }
    );
  }

  async function handleChangeOutside(channelId: string, connection: string, place?: string) {
    const connName = connectionById.get(connection)?.name ?? 'your connection';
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
        fallbackError: 'Could not update the outside end of this channel.',
        onSuccess: (result) => {
          setChannelDialog(null);
          setDialogError(null);
          if (result.code) {
            setOneTimeSecret({
              kind: 'channel-code',
              connectionName: connName,
              value: result.code,
            });
          }
          setStatusNotice(`Confirmation restarted on ${connName}.`);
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
    const connName = connectionById.get(channel.connection)?.name ?? 'your connection';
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
              connectionName: connName,
              value: result.code,
            });
          }
          setStatusNotice(`New confirmation code created for ${connName}.`);
        },
      }
    );
  }

  async function handleConfirmIncoming(channel: ChannelRecord) {
    if (!channel.outside) return;
    const answer = channel.outside;
    await runAction(() => client.operations['channel.confirm']({ id: channel.id, answer }), {
      fallbackError: 'Could not confirm this channel.',
      onSuccess: () => {
        setStatusNotice('Channel confirmed and open.');
      },
    });
  }

  async function handleConfirmOutgoing(channel: ChannelRecord) {
    const code = (codeDrafts[channel.id] ?? '').trim();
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
        fallbackError: 'Could not add this connection.',
        onSuccess: (result) => {
          setConnectionDialog(null);
          setDialogError(null);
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
          setConnectionDialog(null);
          setDialogError(null);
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
      await runAction(() => client.operations['channel.close']({ id: current.channel.id }), {
        inDialog: true,
        fallbackError: 'Could not close this channel.',
        onSuccess: () => {
          setDangerDialog(null);
          setDialogError(null);
          setCodeDrafts((prev) => {
            const next = { ...prev };
            delete next[current.channel.id];
            return next;
          });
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
            setDangerDialog(null);
            setDialogError(null);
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
          fallbackError: 'Could not replace the connection key.',
          onSuccess: (result) => {
            setDangerDialog(null);
            setDialogError(null);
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
          setDangerDialog(null);
          setDialogError(null);
          setStatusNotice(
            `Account change recorded for "${result.connection.name}". Channels on it now require confirmation again.`
          );
        },
      }
    );
  }

  const canOpenChannel =
    !disconnected && !busy && inventory.kind === 'observed' && connections.some((c) => c.enabled);
  const canAddConnection =
    !disconnected &&
    !busy &&
    inventory.kind === 'observed' &&
    programs.length > 0 &&
    Boolean(callerUserId);

  return (
    <Page>
      <PageHeader
        eyebrow="User"
        title="My channels"
        subtitle="Connect your OpenKit inbox or an agent to chat apps and external programs. Approvals and decisions always stay in OpenKit."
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
                  : !connections.some((c) => c.enabled)
                    ? 'Add and enable a connection before opening a channel.'
                    : undefined
              }
              onPress={() => {
                setDialogError(null);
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

      {actionError ? (
        <InlineAlert message={actionError} onRetry={() => void refreshInventory()} />
      ) : null}

      {inventory.kind === 'loading' ? (
        <Skeleton lines={5} />
      ) : inventory.kind === 'denied' ? (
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
              message="Could not refresh your channels. Previous values stay visible below."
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
                  connections.some((item) => item.enabled)
                    ? 'Open a channel to receive notices or talk to an agent from outside OpenKit.'
                    : 'Add a connection below first, then open a channel.'
                }
                action={
                  connections.some((item) => item.enabled) ? (
                    <Button
                      variant="secondary"
                      isDisabled={disconnected || busy}
                      onPress={() => {
                        setDialogError(null);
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
                  const status = describeChannelStatus(channel, program);
                  const connectionLabel = connection?.name ?? 'Unavailable connection';
                  const expiringSoon = isChannelExpiringSoon(channel.expiresAt);
                  const isSendOnly = program ? !program.input : false;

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
                              {formatConnectionOwner(connection.owner, workspaces, callerUserId)}
                            </Tag>
                          ) : null}
                        </div>
                        <StatusLight tone={status.tone}>{status.label}</StatusLight>
                      </div>

                      <p className="text-sm text-fg-muted break-words">{status.guidance}</p>

                      <dl className="grid grid-cols-1 gap-2 text-xs text-fg-muted min-[640px]:grid-cols-2">
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Inside OpenKit</dt>
                          <dd className="break-words">
                            {formatInsideTarget(channel.inside, workspaces)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Outside place</dt>
                          <dd className="break-words">{formatOutsideEnd(channel.outside)}</dd>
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

                      {channel.state === 'waiting' && isSendOnly ? (
                        <div className="flex flex-wrap items-end gap-2">
                          <TextField
                            label="Confirmation code"
                            value={codeDrafts[channel.id] ?? ''}
                            onChange={(value) =>
                              setCodeDrafts((prev) => ({ ...prev, [channel.id]: value }))
                            }
                            autoComplete="off"
                            placeholder="Enter code"
                            isDisabled={disconnected || busy}
                            className="min-w-0 flex-1"
                          />
                          <ActionButton
                            isDisabled={
                              disconnected || busy || !(codeDrafts[channel.id] ?? '').trim()
                            }
                            onPress={() => void handleConfirmOutgoing(channel)}
                          >
                            Confirm code
                          </ActionButton>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator pt-2.5">
                        <ActionGroup aria-label={`Actions for ${connectionLabel}`}>
                          {channel.state === 'waiting' && !isSendOnly && channel.outside ? (
                            <ActionButton
                              isDisabled={disconnected || busy}
                              onPress={() => void handleConfirmIncoming(channel)}
                            >
                              Confirm account
                            </ActionButton>
                          ) : null}
                          {channel.state === 'waiting' && !isSendOnly && !channel.outside ? (
                            <ActionButton
                              isDisabled={disconnected || busy}
                              onPress={() => void handleRequestNewCode(channel)}
                            >
                              Request new code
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

                        <Menu
                          icon="more"
                          label={`More actions for ${connectionLabel}`}
                          onAction={(key) => {
                            if (disconnected || busy) return;
                            const action = String(key);
                            setDialogError(null);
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
                                connectionName: connectionLabel,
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
                    : programs.length === 0
                      ? 'No connection programs are available on this server.'
                      : undefined
                }
                onPress={() => {
                  setDialogError(null);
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
                  programs.length > 0
                    ? 'Add a connection to link a chat app or your own program to OpenKit.'
                    : 'No connection programs are enabled on this server.'
                }
                action={
                  canAddConnection ? (
                    <Button
                      variant="secondary"
                      onPress={() => {
                        setDialogError(null);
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
                  const manageable = canManageConnection(
                    connection,
                    callerUserId,
                    canManageServer,
                    authorizedWorkspaceIds
                  );
                  const linkedCount = channels.filter(
                    (item) => item.connection === connection.id
                  ).length;

                  return (
                    <ListRow
                      key={connection.id}
                      className="flex-wrap items-start justify-between gap-y-2"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-fg-strong break-words">
                            {connection.name}
                          </span>
                          <Tag>{program?.name ?? connection.program}</Tag>
                          <Tag>
                            {formatConnectionOwner(connection.owner, workspaces, callerUserId)}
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
                            label={`Connection actions for ${connection.name}`}
                            onAction={(key) => {
                              if (disconnected || busy) return;
                              const action = String(key);
                              setDialogError(null);
                              if (action === 'edit') {
                                setConnectionDialog({ kind: 'edit', connection });
                              } else if (action === 'rotate-key') {
                                setDangerDialog({ kind: 'rotate-key', connection });
                              } else if (action === 'declare-account') {
                                setDangerDialog({ kind: 'declare-account', connection });
                              } else if (action === 'remove') {
                                setDangerDialog({
                                  kind: 'remove-connection',
                                  connection,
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
                              {
                                id: 'rotate-key',
                                label: 'Replace key',
                                isDisabled: disconnected || busy,
                              },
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
          connections={connections}
          programs={programs}
          workspaces={workspaces}
          callerUserId={callerUserId}
          busy={busy}
          error={dialogError}
          onCancel={() => {
            setChannelDialog(null);
            setDialogError(null);
          }}
          onSubmitOpen={handleOpenChannel}
          onSubmitInside={handleChangeInside}
          onSubmitOutside={handleChangeOutside}
        />
      ) : null}

      {connectionDialog && callerUserId ? (
        <ConnectionFormDialog
          mode={connectionDialog}
          programs={programs}
          workspaces={workspaces}
          callerUserId={callerUserId}
          canManageServer={canManageServer}
          busy={busy}
          error={dialogError}
          onCancel={() => {
            setConnectionDialog(null);
            setDialogError(null);
          }}
          onSubmitAdd={handleAddConnection}
          onSubmitEdit={handleEditConnection}
        />
      ) : null}

      {dangerDialog ? (
        <ConfirmDangerDialog
          action={dangerDialog}
          busy={busy}
          error={dialogError}
          onCancel={() => {
            setDangerDialog(null);
            setDialogError(null);
          }}
          onConfirm={handleConfirmDanger}
        />
      ) : null}
    </Page>
  );
}
