import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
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
  type ChannelDialogState,
  ChannelFormDialog,
  type ConfirmChannelDangerState,
  ConfirmDangerDialog,
  type ConnectionDialogState,
  ConnectionFormDialog,
  OneTimeSecretDialog,
} from './MyChannelsDialogs';
import {
  buildConnectionLabels,
  buildWorkspaceLabels,
  type ChannelConnectionOwner,
  type ChannelConnectionRecord,
  type ChannelInsideTarget,
  type ChannelInventory,
  type ChannelOneTimeSecret,
  type ChannelOutsideEnd,
  type ChannelProgramRecord,
  type ChannelRecord,
  type ChannelWorkspaceOption,
  challengeDraftKey,
  channelCloseFingerprint,
  describeChannelActionError,
  describeChannelStatus,
  describeConnectionStatus,
  formatChannelTime,
  formatConnectionDirection,
  formatConnectionOwner,
  formatInsideTarget,
  inspectOutsideEnd,
  isChannelExpiringSoon,
  isOneTimeSecretStillValid,
  isUncertainActionError,
  type PendingOutcomeCheck,
  type PendingOutcomeCheckKind,
  programRequiresVaultSetup,
} from './my-channels-model';

const MY_CHANNELS_SUBTITLE =
  'Connect your OpenKit inbox to chat apps and external programs. Approvals and decisions always stay in OpenKit.';

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiCallError && error.status === 401;
}

function pendingCheckKey(kind: PendingOutcomeCheckKind, targetId: string | null): string {
  return `${kind}:${targetId ?? '*'}`;
}

function upsertPendingCheck(
  checks: readonly PendingOutcomeCheck[],
  next: PendingOutcomeCheck
): readonly PendingOutcomeCheck[] {
  const key = pendingCheckKey(next.kind, next.targetId);
  const existingIndex = checks.findIndex(
    (item) => pendingCheckKey(item.kind, item.targetId) === key
  );
  if (existingIndex === -1) return [...checks, next];
  return checks.map((item, idx) => (idx === existingIndex ? next : item));
}

function findPendingCheck(
  checks: readonly PendingOutcomeCheck[],
  kind: PendingOutcomeCheckKind,
  targetId: string | null = null
): PendingOutcomeCheck | null {
  return (
    checks.find(
      (item) =>
        item.kind === kind &&
        (item.targetId === null || targetId === null || item.targetId === targetId)
    ) ?? null
  );
}

/**
 * Current person's inbox channels and connections (DESIGN.md §9.11–9.15, §12–13).
 *
 * All displayed inventory, open dialogs, in-flight requests, one-time keys/codes, and typed code
 * drafts belong strictly to one verified account and one live challenge, and reconcile live
 * against the newest observed `channel.list`.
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

  // Drop cached channel entries belonging to any other verified account or generation.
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

  // Monotonic sequence per successful fresh `channel.list` payload so one-time disclosures and
  // late replies reconcile reliably even when two fetches settle in the same millisecond.
  const listSuccessSeqRef = useRef(0);
  const listSeqByDataRef = useRef(new WeakMap<ChannelInventory, number>());
  const latestSuccessListRef = useRef<{
    readonly seq: number;
    readonly data: ChannelInventory;
  } | null>(null);

  const channelInventoryKey = useMemo(
    () => [...accountChannelsKey, 'list', generation, callerUserId] as const,
    [generation, callerUserId]
  );

  const inventory = useObservedQuery<ChannelInventory>(
    {
      queryKey: channelInventoryKey,
      structuralSharing: false,
      queryFn: async ({ signal }) => {
        const result = await client.operations['channel.list']({}, { signal });
        signal.throwIfAborted();
        const snapshot: ChannelInventory = {
          channels: [...result.channels],
          connections: [...result.connections],
          connectionOwners: [...result.connectionOwners],
          programs: [...result.programs],
        };
        const seq = ++listSuccessSeqRef.current;
        listSeqByDataRef.current.set(snapshot, seq);
        latestSuccessListRef.current = { seq, data: snapshot };
        return snapshot;
      },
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
  // Unknown non-idempotent outcomes accumulate on the page (never erased by Cancel or another action)
  // until a fresh successful `channel.list` completes.
  const [pendingOutcomeChecks, setPendingOutcomeChecks] = useState<readonly PendingOutcomeCheck[]>(
    []
  );
  const [oneTimeSecret, setOneTimeSecret] = useState<ChannelOneTimeSecret | null>(null);
  const [channelDialog, setChannelDialog] = useState<ChannelDialogState | null>(null);
  const [connectionDialog, setConnectionDialog] = useState<ConnectionDialogState | null>(null);
  const [dangerDialog, setDangerDialog] = useState<ConfirmChannelDangerState | null>(null);
  // Outgoing confirmation code drafts stay strictly in local state and are bound to one live challenge.
  const [codeDrafts, setCodeDrafts] = useState<Record<string, ScopedCodeDraft>>({});
  const [localChallengeSeq, setLocalChallengeSeq] = useState<Record<string, number>>({});

  const data = inventory.kind === 'observed' ? inventory.data : undefined;
  const currentListSeq = data ? (listSeqByDataRef.current.get(data) ?? 0) : 0;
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
      setPendingOutcomeChecks([]);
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

  const isRetained = inventory.kind === 'observed' && inventory.retained;

  // Retained observations cannot verify management rights: close open management dialogs
  // unless they are actively showing a pending unknown-outcome check (whose submit stays disabled).
  useEffect(() => {
    if (isRetained) {
      setConnectionDialog((current) =>
        current &&
        current.kind === 'add' &&
        findPendingCheck(pendingOutcomeChecks, 'add-connection') !== null
          ? current
          : null
      );
      setDangerDialog((current) => {
        if (!current || current.kind === 'close-channel') return current;
        if (
          current.kind === 'rotate-key' &&
          findPendingCheck(pendingOutcomeChecks, 'rotate-key', current.connectionId) !== null
        ) {
          return current;
        }
        return null;
      });
    }
  }, [isRetained, pendingOutcomeChecks]);

  // Dismiss any open one-time secret when a newer fresh successful list proves its owner ended.
  useEffect(() => {
    if (!oneTimeSecret || !data || !hasCurrentAuthority) return;
    if (currentListSeq <= oneTimeSecret.issuedAfterListSeq) return;
    if (!isOneTimeSecretStillValid(oneTimeSecret, data)) {
      setOneTimeSecret(null);
    }
  }, [oneTimeSecret, data, hasCurrentAuthority, currentListSeq]);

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

  const workspaceLabels = useMemo(() => buildWorkspaceLabels(workspaces), [workspaces]);
  const connectionLabels = useMemo(
    () => buildConnectionLabels(connections, programs, workspaceLabels, callerUserId),
    [connections, programs, workspaceLabels, callerUserId]
  );

  const channelById = new Map<string, ChannelRecord>(channels.map((item) => [item.id, item]));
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

  function closeDialogsKeepingPendingCheck() {
    setChannelDialog(null);
    setConnectionDialog(null);
    setDangerDialog(null);
    setDialogError(null);
  }

  async function refreshInventory() {
    if (checkingList) return;
    setActionError(null);
    setListCheckNotice(null);
    if (pendingOutcomeChecks.length > 0) {
      await handleCheckCurrentList();
      return;
    }
    await queries.invalidateQueries({ queryKey: channelInventoryKey });
  }

  async function handleCheckCurrentList() {
    if (checkingList || disconnected) return;
    setCheckingList(true);
    try {
      const result = await inventory.refetch();
      if (!mountedRef.current || inventoryKindRef.current === 'denied') return;
      if (result.isError) {
        setPendingOutcomeChecks((current) =>
          current.map((item) => ({
            ...item,
            message:
              'Could not refresh the current list yet. Try checking again before repeating this action.',
          }))
        );
        return;
      }
      setPendingOutcomeChecks([]);
      closeDialogsKeepingPendingCheck();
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
      readonly onSuccess: (result: T, startedListSeq: number) => void;
      readonly fallbackError: string;
      readonly inDialog?: boolean;
      readonly nonIdempotentCheck?: {
        readonly kind: PendingOutcomeCheckKind;
        readonly targetId: string | null;
      };
    }
  ): Promise<boolean> {
    const isDeniedNow = () => inventoryKindRef.current === 'denied';
    if (busy || disconnected || isDeniedNow()) return false;
    const seq = ++requestSeqRef.current;
    const startedListSeq = listSuccessSeqRef.current;
    setBusy(true);
    setStatusNotice(null);
    setListCheckNotice(null);
    if (options.inDialog) {
      setDialogError(null);
    } else {
      setActionError(null);
    }

    try {
      const result = await operation();
      if (!mountedRef.current || requestSeqRef.current !== seq || isDeniedNow()) {
        return false;
      }
      options.onSuccess(result, startedListSeq);
      await queries.invalidateQueries({ queryKey: channelInventoryKey });
      return true;
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq || isDeniedNow()) {
        return false;
      }
      if (isUnauthorizedError(error)) {
        void queries.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      }
      const isUncertainNonIdempotent =
        Boolean(options.nonIdempotentCheck) && isUncertainActionError(error);
      const message = describeChannelActionError(error, options.fallbackError);
      if (isUncertainNonIdempotent && options.nonIdempotentCheck) {
        const nextCheck: PendingOutcomeCheck = {
          kind: options.nonIdempotentCheck.kind,
          targetId: options.nonIdempotentCheck.targetId,
          message:
            "We couldn't confirm whether that change finished. Check the current list before trying again so you don't create a duplicate.",
        };
        setPendingOutcomeChecks((prev) => upsertPendingCheck(prev, nextCheck));
      } else if (options.inDialog) {
        setDialogError(message);
      } else {
        setActionError(message);
      }
      if (!isObservedAccessDenied(error) && !isUncertainNonIdempotent) {
        await queries.invalidateQueries({ queryKey: channelInventoryKey });
      }
      return false;
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false);
      }
    }
  }

  function presentSecretIfValid(
    secret: ChannelOneTimeSecret,
    startedListSeq: number,
    existingOwner: boolean
  ) {
    const latest = latestSuccessListRef.current;
    if (latest && latest.seq > startedListSeq) {
      if (existingOwner) {
        if (!isOneTimeSecretStillValid(secret, latest.data)) return;
      } else if (
        secret.kind === 'channel-code' &&
        latest.data.channels.some((item) => item.id === secret.channelId) &&
        !isOneTimeSecretStillValid(secret, latest.data)
      ) {
        return;
      }
    }
    setOneTimeSecret(secret);
  }

  async function handleOpenChannel(input: {
    readonly connection: string;
    readonly inside: ChannelInsideTarget;
    readonly place?: string;
  }) {
    if (findPendingCheck(pendingOutcomeChecks, 'open-channel') !== null) return;
    const connLabel = connectionLabels.get(input.connection) ?? 'your connection';
    await runAction(() => client.operations['channel.open'](input), {
      inDialog: true,
      nonIdempotentCheck: { kind: 'open-channel', targetId: null },
      fallbackError: 'Could not open this channel.',
      onSuccess: (result, startedListSeq) => {
        closeDialogsKeepingPendingCheck();
        if (result.code) {
          presentSecretIfValid(
            {
              kind: 'channel-code',
              channelId: result.channel.id,
              connectionId: result.channel.connection,
              connectionName: connLabel,
              channelSince: result.channel.since,
              value: result.code,
              issuedAfterListSeq: listSuccessSeqRef.current,
            },
            startedListSeq,
            false
          );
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
    const liveChannel = channelById.get(channelId);
    if (!liveChannel) return;
    if (
      channelDialog?.kind === 'change-inside' &&
      liveChannel.connection !== channelDialog.openedConnectionId
    ) {
      return;
    }
    await runAction(
      () =>
        client.operations['channel.update']({ id: channelId, change: { kind: 'inside', inside } }),
      {
        inDialog: true,
        fallbackError: 'Could not update the channel destination.',
        onSuccess: () => {
          closeDialogsKeepingPendingCheck();
          setStatusNotice('Channel destination updated.');
        },
      }
    );
  }

  async function handleChangeOutside(
    channelId: string,
    connection: string,
    place?: string,
    explicitChoice = false
  ) {
    if (findPendingCheck(pendingOutcomeChecks, 'change-outside', channelId) !== null) return;
    const liveChannel = channelById.get(channelId);
    if (!liveChannel) return;
    if (channelDialog?.kind === 'change-outside') {
      if (JSON.stringify(liveChannel.inside) !== channelDialog.openedInsideKey) return;
      if (liveChannel.connection !== channelDialog.openedConnectionId && !explicitChoice) return;
    }
    const connLabel = connectionLabels.get(connection) ?? 'your connection';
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
        nonIdempotentCheck: { kind: 'change-outside', targetId: channelId },
        fallbackError: 'Could not update the outside end of this channel.',
        onSuccess: (result, startedListSeq) => {
          closeDialogsKeepingPendingCheck();
          if (result.code) {
            presentSecretIfValid(
              {
                kind: 'channel-code',
                channelId: result.channel.id,
                connectionId: result.channel.connection,
                connectionName: connLabel,
                channelSince: result.channel.since,
                value: result.code,
                issuedAfterListSeq: listSuccessSeqRef.current,
              },
              startedListSeq,
              true
            );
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
    if (findPendingCheck(pendingOutcomeChecks, 'change-outside', channel.id) !== null) return;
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
        nonIdempotentCheck: { kind: 'change-outside', targetId: channel.id },
        fallbackError: 'Could not issue a new confirmation code.',
        onSuccess: (result, startedListSeq) => {
          if (result.code) {
            presentSecretIfValid(
              {
                kind: 'channel-code',
                channelId: result.channel.id,
                connectionId: result.channel.connection,
                connectionName: connLabel,
                channelSince: result.channel.since,
                value: result.code,
                issuedAfterListSeq: listSuccessSeqRef.current,
              },
              startedListSeq,
              true
            );
          }
          setStatusNotice(`New confirmation code created for ${connLabel}.`);
        },
      }
    );
  }

  async function handleConfirmIncoming(channelId: string, seenOutside: ChannelOutsideEnd) {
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
    if (!hasCurrentAuthority) return;
    if (findPendingCheck(pendingOutcomeChecks, 'add-connection') !== null) return;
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
        nonIdempotentCheck: { kind: 'add-connection', targetId: null },
        fallbackError: 'Could not add this connection.',
        onSuccess: (result, startedListSeq) => {
          closeDialogsKeepingPendingCheck();
          if (result.key) {
            presentSecretIfValid(
              {
                kind: 'connection-key',
                connectionId: result.connection.id,
                connectionName: result.connection.name,
                value: result.key,
                issuedAfterListSeq: listSuccessSeqRef.current,
              },
              startedListSeq,
              false
            );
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
    const liveConn = connectionById.get(input.id);
    if (!hasCurrentAuthority || !liveConn || !liveConn.canManage) return;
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
          closeDialogsKeepingPendingCheck();
          setStatusNotice(`Connection "${result.connection.name}" updated.`);
        },
      }
    );
  }

  async function handleRetryConnection(connection: ChannelConnectionRecord) {
    if (!hasCurrentAuthority || !connection.canManage) return;
    await runAction(() => client.operations['channel.connection-retry']({ id: connection.id }), {
      fallbackError: 'Could not retry this connection.',
      onSuccess: () => {
        setStatusNotice(`Retried connection "${connection.name}".`);
      },
    });
  }

  // Resolve live targets for any currently open dialogs.
  const activeChannelDialogTarget =
    channelDialog && channelDialog.kind !== 'open'
      ? (channelById.get(channelDialog.channelId) ?? null)
      : null;

  const activeConnectionDialogTarget =
    connectionDialog && connectionDialog.kind === 'edit'
      ? (connectionById.get(connectionDialog.connectionId) ?? null)
      : null;

  const activeDangerChannel =
    dangerDialog?.kind === 'close-channel'
      ? (channelById.get(dangerDialog.channelId) ?? null)
      : null;
  const activeDangerConnection =
    dangerDialog && dangerDialog.kind !== 'close-channel'
      ? (connectionById.get(dangerDialog.connectionId) ?? null)
      : activeDangerChannel
        ? (connectionById.get(activeDangerChannel.connection) ?? null)
        : null;

  const activeDangerConnectionLabel = activeDangerConnection
    ? (connectionLabels.get(activeDangerConnection.id) ?? activeDangerConnection.name)
    : 'Unavailable connection';
  const activeDangerInsideLabel = activeDangerChannel
    ? formatInsideTarget(activeDangerChannel.inside, workspaceLabels)
    : '';
  const activeDangerOutsideDisplay = activeDangerChannel
    ? inspectOutsideEnd(activeDangerChannel.outside, activeDangerConnection?.input ?? null)
    : ({ kind: 'none' } as const);
  const activeDangerCloseFingerprint = activeDangerChannel
    ? channelCloseFingerprint(
        activeDangerChannel,
        activeDangerConnectionLabel,
        activeDangerInsideLabel,
        activeDangerOutsideDisplay
      )
    : '';
  const closeTargetChanged =
    dangerDialog?.kind === 'close-channel' &&
    activeDangerChannel !== null &&
    activeDangerCloseFingerprint !== dangerDialog.openedFingerprint;

  async function handleConfirmDanger() {
    if (!dangerDialog) return;
    if (dangerDialog.kind === 'close-channel') {
      if (!activeDangerChannel || closeTargetChanged) return;
      bumpChallengeSeq(activeDangerChannel.id);
      await runAction(() => client.operations['channel.close']({ id: activeDangerChannel.id }), {
        inDialog: true,
        fallbackError: 'Could not close this channel.',
        onSuccess: () => {
          closeDialogsKeepingPendingCheck();
          setStatusNotice('Channel closed and access revoked.');
        },
      });
      return;
    }
    const liveConn = activeDangerConnection;
    if (!hasCurrentAuthority || !liveConn || !liveConn.canManage) return;

    if (dangerDialog.kind === 'remove-connection') {
      await runAction(() => client.operations['channel.connection-remove']({ id: liveConn.id }), {
        inDialog: true,
        fallbackError: 'Could not remove this connection.',
        onSuccess: () => {
          closeDialogsKeepingPendingCheck();
          setStatusNotice(`Connection "${liveConn.name}" removed.`);
        },
      });
      return;
    }
    if (dangerDialog.kind === 'rotate-key') {
      if (liveConn.program !== 'own') return;
      if (findPendingCheck(pendingOutcomeChecks, 'rotate-key', liveConn.id) !== null) return;
      await runAction(
        () =>
          client.operations['channel.connection-update']({
            id: liveConn.id,
            change: { kind: 'key' },
          }),
        {
          inDialog: true,
          nonIdempotentCheck: { kind: 'rotate-key', targetId: liveConn.id },
          fallbackError: 'Could not replace the connection key.',
          onSuccess: (result, startedListSeq) => {
            closeDialogsKeepingPendingCheck();
            if (result.key) {
              presentSecretIfValid(
                {
                  kind: 'connection-key',
                  connectionId: result.connection.id,
                  connectionName: result.connection.name,
                  value: result.key,
                  issuedAfterListSeq: listSuccessSeqRef.current,
                },
                startedListSeq,
                true
              );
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
          id: liveConn.id,
          change: { kind: 'account' },
        }),
      {
        inDialog: true,
        fallbackError: 'Could not record the account change.',
        onSuccess: (result) => {
          closeDialogsKeepingPendingCheck();
          setStatusNotice(
            `Account change recorded for "${result.connection.name}". Channels on it now stop until confirmed again.`
          );
        },
      }
    );
  }

  const channelDialogPendingError =
    channelDialog?.kind === 'open'
      ? (findPendingCheck(pendingOutcomeChecks, 'open-channel')?.message ?? null)
      : channelDialog?.kind === 'change-outside'
        ? (findPendingCheck(pendingOutcomeChecks, 'change-outside', channelDialog.channelId)
            ?.message ?? null)
        : null;

  const connectionDialogPendingError =
    connectionDialog?.kind === 'add'
      ? (findPendingCheck(pendingOutcomeChecks, 'add-connection')?.message ?? null)
      : null;

  const dangerDialogPendingError =
    dangerDialog?.kind === 'rotate-key'
      ? (findPendingCheck(pendingOutcomeChecks, 'rotate-key', dangerDialog.connectionId)?.message ??
        null)
      : null;

  const pagePendingOutcomeMessage =
    pendingOutcomeChecks.length > 0
      ? pendingOutcomeChecks[pendingOutcomeChecks.length - 1]!.message
      : null;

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
            <ActionButton
              isQuiet
              isDisabled={busy || checkingList}
              onPress={() => void refreshInventory()}
            >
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

      {pagePendingOutcomeMessage ? (
        <InlineAlert
          variant="notice"
          message={pagePendingOutcomeMessage}
          action={
            <Button
              variant="secondary"
              size="sm"
              isDisabled={checkingList || disconnected}
              onPress={() => void handleCheckCurrentList()}
            >
              {checkingList ? 'Checking…' : 'Check current list'}
            </Button>
          }
        />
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
                    ? 'Open a channel to receive inbox notices from outside OpenKit.'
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
                  const insideLabel = formatInsideTarget(channel.inside, workspaceLabels);
                  const outsideDisplay = inspectOutsideEnd(
                    channel.outside,
                    connection?.input ?? null
                  );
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
                  const incomingUnidentifiable =
                    channel.state === 'waiting' &&
                    isTwoWay &&
                    outsideDisplay.kind === 'pair' &&
                    !outsideDisplay.identifiable;
                  const seenIncomingCandidate =
                    channel.state === 'waiting' &&
                    isTwoWay &&
                    channel.outside &&
                    outsideDisplay.kind === 'pair' &&
                    outsideDisplay.identifiable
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

                      {incomingUnidentifiable && outsideDisplay.kind === 'pair' ? (
                        <InlineAlert
                          variant="notice"
                          message={
                            outsideDisplay.unidentifiableReason === 'whitespace'
                              ? 'This outside account identifier contains leading, trailing, repeated, or hidden whitespace that cannot be verified reliably here. Request a new code from an account without ambiguous spacing.'
                              : 'This outside account identifier cannot be displayed safely for confirmation. Request a new code or check your connection program.'
                          }
                        />
                      ) : null}

                      <dl className="grid grid-cols-1 gap-2 text-xs text-fg-muted min-[640px]:grid-cols-2">
                        <div className="min-w-0">
                          <dt className="font-bold text-fg">Inside OpenKit</dt>
                          <dd className="break-words">{insideLabel}</dd>
                        </div>
                        {outsideDisplay.kind === 'destination' ? (
                          <div className="min-w-0">
                            <dt className="font-bold text-fg">Outside destination</dt>
                            <dd className="break-words">{outsideDisplay.destination}</dd>
                          </div>
                        ) : outsideDisplay.kind === 'pair' ? (
                          <>
                            <div className="min-w-0">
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
                            <div className="min-w-0">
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
                          <div className="min-w-0">
                            <dt className="font-bold text-fg">Outside place</dt>
                            <dd>Not confirmed yet</dd>
                          </div>
                        )}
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
                                isDisabled={
                                  disconnected ||
                                  busy ||
                                  findPendingCheck(
                                    pendingOutcomeChecks,
                                    'change-outside',
                                    channel.id
                                  ) !== null
                                }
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
                                  setChannelDialog({
                                    kind: 'change-outside',
                                    channelId: channel.id,
                                    openedConnectionId: channel.connection,
                                    openedInsideKey: JSON.stringify(channel.inside),
                                  });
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
                            if (action === 'renew') {
                              void handleSimpleChannelUpdate(channel, 'renew');
                            } else if (action === 'change-inside') {
                              setChannelDialog({
                                kind: 'change-inside',
                                channelId: channel.id,
                                openedConnectionId: channel.connection,
                              });
                            } else if (action === 'change-outside') {
                              setChannelDialog({
                                kind: 'change-outside',
                                channelId: channel.id,
                                openedConnectionId: channel.connection,
                                openedInsideKey: JSON.stringify(channel.inside),
                              });
                            } else if (action === 'close') {
                              setDangerDialog({
                                kind: 'close-channel',
                                channelId: channel.id,
                                openedFingerprint: channelCloseFingerprint(
                                  channel,
                                  connectionLabel,
                                  insideLabel,
                                  outsideDisplay
                                ),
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
                              if (action === 'edit') {
                                setConnectionDialog({
                                  kind: 'edit',
                                  connectionId: connection.id,
                                });
                              } else if (action === 'rotate-key' && supportsKeyReplace) {
                                setDangerDialog({
                                  kind: 'rotate-key',
                                  connectionId: connection.id,
                                });
                              } else if (action === 'declare-account') {
                                setDangerDialog({
                                  kind: 'declare-account',
                                  connectionId: connection.id,
                                });
                              } else if (action === 'remove') {
                                setDangerDialog({
                                  kind: 'remove-connection',
                                  connectionId: connection.id,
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
          liveChannel={activeChannelDialogTarget}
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
          pendingCheckError={channelDialogPendingError}
          onCheckCurrentList={handleCheckCurrentList}
          onCancel={closeDialogsKeepingPendingCheck}
          onSubmitOpen={handleOpenChannel}
          onSubmitInside={handleChangeInside}
          onSubmitOutside={handleChangeOutside}
        />
      ) : null}

      {connectionDialog ? (
        <ConnectionFormDialog
          mode={connectionDialog}
          liveConnection={activeConnectionDialogTarget}
          hasCurrentAuthority={hasCurrentAuthority}
          programs={programs}
          connectionOwners={connectionOwners}
          workspaceLabels={workspaceLabels}
          disconnected={disconnected}
          busy={busy}
          checkingList={checkingList}
          error={dialogError}
          pendingCheckError={connectionDialogPendingError}
          onCheckCurrentList={handleCheckCurrentList}
          onCancel={closeDialogsKeepingPendingCheck}
          onSubmitAdd={handleAddConnection}
          onSubmitEdit={handleEditConnection}
        />
      ) : null}

      {dangerDialog ? (
        <ConfirmDangerDialog
          state={dangerDialog}
          hasCurrentAuthority={hasCurrentAuthority}
          liveChannel={activeDangerChannel}
          liveConnection={activeDangerConnection}
          connectionLabel={activeDangerConnectionLabel}
          insideLabel={activeDangerInsideLabel}
          outsideDisplay={activeDangerOutsideDisplay}
          affectedChannelCount={
            activeDangerConnection
              ? channels.filter((item) => item.connection === activeDangerConnection.id).length
              : 0
          }
          closeTargetChanged={closeTargetChanged}
          onAcknowledgeCloseChange={() => {
            if (dangerDialog.kind === 'close-channel' && activeDangerChannel) {
              setDangerDialog({
                kind: 'close-channel',
                channelId: activeDangerChannel.id,
                openedFingerprint: activeDangerCloseFingerprint,
              });
            }
          }}
          disconnected={disconnected}
          busy={busy}
          checkingList={checkingList}
          error={dialogError}
          pendingCheckError={dangerDialogPendingError}
          onCheckCurrentList={handleCheckCurrentList}
          onCancel={closeDialogsKeepingPendingCheck}
          onConfirm={handleConfirmDanger}
        />
      ) : null}
    </Page>
  );
}
