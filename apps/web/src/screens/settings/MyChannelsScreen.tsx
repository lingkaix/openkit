import { ApiCallError } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { CopyText } from '../../app/CopyText';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import { type ChangeSnapshot, currentList, held as isHeld } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  Menu,
  type MenuItem,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  Switch,
  TextField,
  useObservedQuery,
} from '../../primitives';
import { accountGeneration } from '../account/generation';
import { useAccountAdmission, useAccountIdentity } from '../account/session';
import { ChannelFacts, ConnectionFacts, MyChannelsDialog } from './MyChannelsDialogs';
import {
  type CredentialsState,
  DesktopOfferRow,
  DesktopPairRow,
  pairStatus,
} from './MyChannelsPairs';
import {
  basisOf,
  belongs,
  type Channel,
  type ChannelsSnapshot,
  type CredentialList,
  channelLabel,
  connectionLabel,
  connectionOf,
  eligibleDesktopGrants,
  isCloseAction,
  isListOf,
  type Secret,
  type Target,
  usableConnections,
  type View,
  viewOf,
  type Workspace,
  when,
} from './my-channels-model';
import { isOffline, pairBlocked, pairId, useMyChannelsSession } from './my-channels-session';

const STALE_AFTER_MS = 60_000;
const WAITING_READ_MS = 5_000;
const FOCUS_RETURN_MS = 50;
const OFFLINE =
  'You are offline. Nothing is sent, closing a channel included, until you reconnect.';

function Frame({
  actions,
  children,
}: {
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Page>
      <PageHeader
        title="My channels"
        subtitle="Connect your OpenKit inbox to chat apps and external programs, or connect two desktop agents in a Workspace. Approvals and decisions always stay in OpenKit."
        actions={actions}
      />
      {children}
    </Page>
  );
}

function Refused({ error }: { readonly error: unknown }) {
  const signedOut = error instanceof ApiCallError && error.status === 401;
  return (
    <Frame>
      <EmptyState
        icon="key"
        title={signedOut ? 'Sign in required' : 'Access denied'}
        hint={
          signedOut
            ? 'Sign in to view and manage your channels.'
            : 'Your account does not have permission to view channels.'
        }
      />
    </Frame>
  );
}

/**
 * The Channels of the signed-in person. The page state lives as long as the confirmed sign-in: a
 * check of the same identity hides it, and only another person, another sign-in or a refusal ends it.
 */
export function MyChannelsScreen() {
  const identity = useAccountIdentity();
  const admission = useAccountAdmission({ enabled: false });
  const generation = accountGeneration();
  const [signIn, setSignIn] = useState<string | null>(null);
  const checking = admission.isFetching || identity.isFetching;
  const caller = identity.isSuccess && !checking ? identity.data : undefined;
  const refused = isObservedAccessDenied(identity.error);
  const confirmed = caller
    ? `${generation}:${caller.userId}`
    : !refused && signIn?.startsWith(`${generation}:`)
      ? signIn
      : null;
  if (confirmed !== signIn) setSignIn(confirmed);
  const workspaces = useMemo<readonly Workspace[]>(
    () => admission.data?.items.map(({ workspace }) => workspace) ?? [],
    [admission.data]
  );

  return (
    <>
      {confirmed ? (
        <MyChannels
          key={confirmed}
          user={confirmed.slice(confirmed.indexOf(':') + 1)}
          viewerName={caller?.name ?? null}
          generation={generation}
          workspaces={workspaces}
          hidden={!caller}
        />
      ) : null}
      {caller ? null : refused ? (
        <Refused error={identity.error} />
      ) : (
        <Frame>
          {identity.isError ? (
            <InlineAlert
              message="Couldn't verify your account."
              onRetry={() => void identity.refetch()}
            />
          ) : (
            <Skeleton lines={5} />
          )}
        </Frame>
      )}
    </>
  );
}

/**
 * The newest successful channel.list is the only knowledge of this page. After every action the page
 * offers no other one, except closing a Channel, until a list that was read afterwards has arrived.
 * What the person has open, and everything that is sent, belongs to the session.
 */
function MyChannels({
  user,
  viewerName,
  generation,
  workspaces,
  hidden,
}: {
  readonly user: string;
  readonly viewerName: string | null;
  readonly generation: number;
  readonly workspaces: readonly Workspace[];
  readonly hidden: boolean;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const offline = useConnection().posture === 'offline' || isOffline();
  // Sign-in and sign-out clear the queries of the settings.
  const listKey = useMemo(
    () => ['settings', 'my-channels', generation, user] as const,
    [generation, user]
  );
  const credentialsKey = useMemo(
    () => ['settings', 'my-channels-credentials', generation, user] as const,
    [generation, user]
  );

  const { session, held, changes, change, closingChanges, pairChanges, saved } =
    useMyChannelsSession(generation, user, listKey, credentialsKey);
  const { dialog, secrets, notice } = held;
  const page = useRef<HTMLDivElement>(null);

  const list = useObservedQuery<ChannelsSnapshot>(
    {
      queryKey: listKey,
      enabled: !hidden,
      retry: false,
      queryFn: async ({ signal }) => {
        const [channelList, pairList] = await Promise.all([
          client.operations['channel.list']({}, { signal }),
          client.operations['channel.pair-list']({}, { signal }),
        ]);
        signal.throwIfAborted();
        if (generation !== accountGeneration()) throw new Error('The account changed.');
        const answer: ChannelsSnapshot = {
          ...channelList,
          pairs: pairList.pairs,
          offers: pairList.offers,
        };
        if (!isListOf(answer, user)) throw new ApiCallError(403, 'Access denied');
        return answer;
      },
      refetchInterval: ({ state }) =>
        !state.error &&
        (state.data?.channels.some((channel) => channel.state === 'waiting') ||
          (state.data?.offers?.length ?? 0) > 0)
          ? WAITING_READ_MS
          : false,
    },
    { staleAfterMs: STALE_AFTER_MS, scope: { kind: 'user' } }
  );
  const credentialsQuery = useQuery<CredentialList>({
    queryKey: credentialsKey,
    enabled: !hidden,
    retry: false,
    queryFn: async ({ signal }) => {
      const answer = await client.operations['credential.list']({}, { signal });
      signal.throwIfAborted();
      if (generation !== accountGeneration()) throw new Error('The account changed.');
      return answer;
    },
  });
  const desktopGrants = useMemo(
    () =>
      credentialsQuery.isSuccess ? eligibleDesktopGrants(credentialsQuery.data.items, user) : [],
    [credentialsQuery.data, credentialsQuery.isSuccess, user]
  );
  const credentialsState: CredentialsState = useMemo(
    () => ({
      status: credentialsQuery.isPending ? 'loading' : credentialsQuery.isError ? 'error' : 'ready',
      retry: () => void credentialsQuery.refetch(),
    }),
    [credentialsQuery]
  );
  const waitingReads = saved.filter((s) => s.awaitingRead);
  const failedReads = waitingReads.filter((s) => s.checkFailed);
  const invalidated = useSyncExternalStore(
    (changed) => queryClient.getQueryCache().subscribe(changed),
    () => queryClient.getQueryState(listKey)?.isInvalidated === true
  );
  const invalid = invalidated || waitingReads.length > 0;
  const newestList = list.kind === 'observed' ? list.data : null;
  const view = useMemo(
    () => newestList && viewOf(newestList, workspaces, user, desktopGrants),
    [newestList, workspaces, user, desktopGrants]
  );

  // Focus goes back to the control that opened the dialog, or to the heading when it is gone.
  const isOpen = dialog !== null;
  useEffect(() => {
    if (!isOpen) return;
    return () => {
      setTimeout(() => {
        const heading = page.current?.querySelector('h1');
        if (!heading || document.activeElement !== document.body) return;
        heading.tabIndex = -1;
        heading.focus();
      }, FOCUS_RETURN_MS);
    };
  }, [isOpen]);

  if (hidden) return null;
  const unseen = secrets.some(({ shown }) => !shown)
    ? ' Your new key or code is shown after that.'
    : '';
  const failure = `Couldn't load the current list. Until it loads, you can only close channels.${unseen}`;
  const savedNotice = (state: ChangeSnapshot) => (
    <ChangeStatus
      key={state.id}
      changes={changes}
      state={state}
      readError={state.denied ? undefined : `Saved. ${failure}`}
    />
  );
  const savedNotices = saved.map(savedNotice);
  if (waitingReads.length && list.kind !== 'observed') return <Frame>{savedNotices}</Frame>;
  if (list.kind === 'denied') return <Refused error={list.error} />;
  if (!session || !view || list.kind !== 'observed') {
    return (
      <Frame>
        {savedNotices}
        {list.kind === 'failed' ? (
          <InlineAlert message="Couldn't load your channels." onRetry={() => void list.refetch()} />
        ) : (
          <Skeleton lines={5} />
        )}
      </Frame>
    );
  }

  const changing = isHeld(change);
  const closing = (id: string) => closingChanges.some((s) => s.reference === id);
  const binding = dialog && session.bind(dialog.target, view);
  const form = binding?.form;
  const draft =
    dialog && form ? { ...dialog, entered: { ...form.values, code: dialog.code } } : null;
  function review() {
    const basis = dialog && view && basisOf(dialog.target, view);
    if (basis && dialog) session?.update(() => ({ dialog: { ...dialog, basis, code: undefined } }));
  }
  const closingDraft = draft?.target.kind === 'close' && closing(draft.target.channel);
  const locked = offline || changing || closingChanges.length > 0 || invalid || list.retained;
  const reload = () => {
    if (failedReads.length) void changes.readAgain(failedReads[0]!);
    else void list.refetch();
    void credentialsQuery.refetch();
  };
  const blocked = offline ? (
    <InlineAlert variant="notice" message={OFFLINE} />
  ) : change?.phase === 'sending' || closingChanges.some((s) => s.phase === 'sending') ? (
    <InlineAlert variant="informative" message="Sending your change. Waiting for the answer." />
  ) : failedReads.length && !list.isFetching ? null : list.retained && !list.isFetching ? (
    <InlineAlert variant="notice" message={failure} onRetry={reload} />
  ) : invalid || list.retained ? (
    <InlineAlert variant="informative" message={`Checking the current list…${unseen}`} />
  ) : null;

  const start = (target: Target) => {
    const basis = basisOf(target, view);
    if (basis === null) return;
    if (
      ['retry', 'accept', 'pause', 'resume', 'renew', 'pair-pause', 'pair-resume'].includes(
        target.kind
      )
    )
      session.send({ target, basis });
    else session.open(target, basis, view, credentialsState.status === 'ready');
  };
  const secretOf = (channel: string | undefined, connection: string) => {
    const secret = secrets.find(
      (item) =>
        item.shown &&
        item.channel === channel &&
        item.connection === connection &&
        belongs(item, view.list)
    );
    return secret ? (
      <SecretPanel
        key={secret.value}
        secret={secret}
        onDone={() =>
          session.update((now) => ({ secrets: now.secrets.filter((other) => other !== secret) }))
        }
      />
    ) : null;
  };
  const { channels, connections, pairs, offers } = view.list;
  const pendingPair = (id: string, closing = false) =>
    pairChanges.some((state) => pairBlocked(state, id, closing));
  const dialogPair = draft ? pairId(draft.target) : undefined;
  // Ordinary changes require the current list. Closing waits only for its own resource.
  const dialogReads =
    draft && isCloseAction(draft.target.kind)
      ? waitingReads.filter((s) => s.key === form?.key || s.id === form?.by?.id)
      : waitingReads;
  const pairKeys = new Set([...pairs, ...offers].map((item) => item.id));
  const status = (state?: ChangeSnapshot) => {
    if (!state || !isHeld(state)) return null;
    const pair = pairs.find((item) => item.id === state.context);
    return (
      <ChangeStatus
        key={state.id}
        changes={changes}
        state={state}
        current={
          state.looked ? <p>{pair ? `Pair status: ${pairStatus(pair)}.` : currentList}</p> : null
        }
      />
    );
  };
  const canOpen = usableConnections(view).length > 0;
  const hasAnyChannel = channels.length > 0 || pairs.length > 0 || offers.length > 0;

  return (
    <div ref={page}>
      <Frame
        actions={
          <>
            <ActionButton isDisabled={list.isFetching || offline} onPress={reload}>
              Refresh
            </ActionButton>
            <Button
              variant="secondary"
              isDisabled={locked || basisOf({ kind: 'add' }, view) === null}
              onPress={() => start({ kind: 'add' })}
            >
              Add connection
            </Button>
            <Button
              variant="secondary"
              isDisabled={locked}
              onPress={() => start({ kind: 'pair-propose' })}
            >
              Connect two desktop agents
            </Button>
            <Button
              variant="primary"
              isDisabled={locked || !canOpen}
              onPress={() => start({ kind: 'open' })}
            >
              Open channel
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <ObservedState
            observedAt={list.observedAt}
            staleAfterMs={STALE_AFTER_MS}
            retained={list.retained}
          />
          {blocked}
          {savedNotices}
          {status(change)}
          {closingChanges.map(status)}
          {pairChanges.filter((state) => !pairKeys.has(state.context as string)).map(status)}
          {notice ? (
            <InlineAlert
              {...notice}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => session.update(() => ({ notice: null }))}
                >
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
          {!hasAnyChannel ? (
            <EmptyState
              icon="chat"
              title="No channels yet"
              hint={
                canOpen
                  ? 'Open a channel for your inbox or connect two desktop agents in a shared Workspace.'
                  : 'Add a connection for your inbox, or connect two desktop agents in a shared Workspace.'
              }
            />
          ) : (
            <>
              {offers.map((offer) => (
                <Card key={`offer:${offer.id}:${offer.binding}`} className="flex flex-col gap-3">
                  <DesktopOfferRow
                    offer={offer}
                    view={view}
                    viewerName={viewerName}
                    credentials={credentialsState}
                    locked={locked || pendingPair(offer.id)}
                    offline={offline || pendingPair(offer.id, true)}
                    onStart={start}
                  />
                  {!pairs.some((pair) => pair.id === offer.id) && pendingPair(offer.id) && (
                    <div className="pt-2">
                      {pairChanges.filter((s) => s.context === offer.id).map(status)}
                    </div>
                  )}
                </Card>
              ))}
              {pairs.map((pair) => (
                <Card key={`pair:${pair.id}`} className="flex flex-col gap-3">
                  <DesktopPairRow
                    pair={pair}
                    view={view}
                    viewerName={viewerName}
                    locked={locked || pendingPair(pair.id)}
                    offline={offline || pendingPair(pair.id, true)}
                    onStart={start}
                  />
                  {pendingPair(pair.id) && (
                    <div className="pt-2">
                      {pairChanges.filter((s) => s.context === pair.id).map(status)}
                    </div>
                  )}
                </Card>
              ))}
              {channels.map((channel) => (
                <Card key={`channel:${channel.id}`}>
                  <ChannelRow
                    channel={channel}
                    view={view}
                    locked={locked}
                    offline={offline || closing(channel.id)}
                    code={secretOf(channel.id, channel.connection)}
                    onStart={start}
                  />
                </Card>
              ))}
            </>
          )}
        </section>

        <section className="flex flex-col gap-3" aria-labelledby="my-connections-heading">
          <h2 id="my-connections-heading" className="text-sm font-bold text-fg-strong">
            Connections
          </h2>
          {connections.length === 0 ? (
            <EmptyState
              icon="connect"
              title="No connections yet"
              hint="Add a connection for your own program to link an outside account to your inbox."
            />
          ) : (
            connections.map((connection) => (
              <Card key={connection.id}>
                <div className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-2">
                    <ConnectionFacts connection={connection} view={view} />
                    {connection.canManage ? (
                      <Menu
                        icon="more"
                        label={`Actions for ${connectionLabel(connection, view)}`}
                        onAction={(kind) =>
                          start({
                            kind: kind as 'edit' | 'key' | 'account' | 'remove' | 'retry',
                            connection: connection.id,
                          })
                        }
                        items={[
                          { id: 'edit', label: 'Edit settings', isDisabled: locked },
                          { id: 'retry', label: 'Try again', isDisabled: locked },
                          ...(connection.program === 'own'
                            ? [{ id: 'key', label: 'Replace key', isDisabled: locked }]
                            : []),
                          { id: 'account', label: 'Declare account change', isDisabled: locked },
                          { id: 'remove', label: 'Remove connection', isDisabled: locked },
                        ]}
                      />
                    ) : null}
                  </div>
                  {connection.problem ? (
                    <InlineAlert variant="notice" message={connection.problem} />
                  ) : null}
                  {connection.lastRequestAt ? (
                    <p className="text-xs text-fg-muted">
                      Last activity: {when(connection.lastRequestAt)}
                    </p>
                  ) : null}
                  {secretOf(undefined, connection.id)}
                </div>
              </Card>
            ))
          )}
        </section>

        {draft && dialog && form && binding ? (
          <MyChannelsDialog
            draft={draft}
            view={view}
            generation={generation}
            viewerName={viewerName}
            credentials={credentialsState}
            sending={
              dialogPair
                ? pendingPair(dialogPair, isCloseAction(draft.target.kind))
                : draft.target.kind === 'close'
                  ? closingDraft
                  : changing
            }
            offline={offline}
            blocked={
              !offline && (dialogReads.length || isCloseAction(draft.target.kind)) ? null : blocked
            }
            comparison={
              form.phase === 'check' ? (
                <DraftConflictNotice
                  form={{
                    ...form,
                    continueFromCurrent() {
                      form.continueFromCurrent();
                      review();
                    },
                  }}
                  label="Review channel changes"
                  {...binding.comparison}
                  onUseNewer={() => {
                    form.discard();
                    review();
                  }}
                  afterCancel={() => session.update(() => ({ dialog: null }))}
                />
              ) : null
            }
            blocker={
              dialogReads.length ? (
                dialogReads.map(savedNotice)
              ) : form.by ? (
                <BlockedBy change={form.by} />
              ) : null
            }
            onEnter={({ code, ...fields }) => {
              if (Object.keys(fields).length) form.edit(fields);
              session.update(({ dialog: open }) => ({
                dialog: open && { ...open, code, refusal: null, pendingMessages: null },
              }));
            }}
            onReview={review}
            onCloseAndReSetup={() =>
              session.update(({ dialog: open }) => {
                if (!open || open.target.kind !== 'pair-confirm') return {};
                const offerId = open.target.offer;
                const offer = view.list.offers.find(({ id }) => id === offerId);
                if (!offer?.replacesId || !offer.second) return {};
                const closeTarget: Target = { kind: 'pair-close', pair: offer.replacesId };
                const closeBasis = basisOf(closeTarget, view);
                if (!closeBasis) return {};
                return {
                  dialog: {
                    target: closeTarget,
                    basis: closeBasis,
                    refusal: null,
                    pendingMessages: null,
                    reSetup: {
                      workspaceId: offer.workspaceId,
                      peerUserId: offer.peerUser,
                      grantId: offer.first.grant,
                      previousPeerGrantId: offer.second.grant,
                      sendLimit: String(offer.sendLimit),
                    },
                  },
                };
              })
            }
            onCancel={() => {
              form.discard();
              session.update(() => ({ dialog: null }));
            }}
            onSend={() => session.send(dialog, form)}
          />
        ) : null}
      </Frame>
    </div>
  );
}

function ChannelRow({
  channel,
  view,
  locked,
  offline,
  code,
  onStart,
}: {
  readonly channel: Channel;
  readonly view: View;
  readonly locked: boolean;
  readonly offline: boolean;
  readonly code: ReactNode;
  readonly onStart: (target: Target) => void;
}) {
  const { id, state, outside, expiresAt } = channel;
  const connection = connectionOf(channel, view);
  const label = channelLabel(channel, view);
  const closeOnly = !connection || channel.inside.kind === 'agent';
  const waiting = !closeOnly && state === 'waiting';
  const item = (key: string, text: string): MenuItem => ({
    id: key,
    label: text,
    isDisabled: locked,
  });
  const answer = (kind: 'move' | 'code' | 'accept', text: string, hint: string) => (
    <div className="flex flex-wrap items-center gap-3 text-xs text-fg-muted">
      <Button
        variant={kind === 'move' ? 'secondary' : 'primary'}
        size="sm"
        aria-label={`${text}: ${label}`}
        isDisabled={locked}
        onPress={() => onStart({ kind, channel: id })}
      >
        {text}
      </Button>
      {hint}
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <ChannelFacts channel={channel} view={view} />
        {closeOnly ? (
          <Button
            variant="secondary"
            size="sm"
            aria-label={`Close channel: ${label}`}
            isDisabled={offline}
            onPress={() => onStart({ kind: 'close', channel: id })}
          >
            Close channel
          </Button>
        ) : (
          <Menu
            icon="more"
            label={`Actions for ${label}`}
            onAction={(kind) =>
              onStart({
                kind: kind as 'pause' | 'resume' | 'renew' | 'inside' | 'move' | 'close',
                channel: id,
              })
            }
            items={[
              ...(state === 'open' ? [item('pause', 'Pause')] : []),
              ...(state === 'paused' ? [item('resume', 'Resume')] : []),
              ...(state === 'waiting' ? [] : [item('renew', 'Renew access')]),
              item('inside', 'Choose Workspaces'),
              item('move', 'Move or start again'),
              { id: 'close', label: 'Close channel', isDisabled: offline },
            ]}
          />
        )}
      </div>
      {channel.problem ? <InlineAlert variant="notice" message={channel.problem} /> : null}
      {code}
      {!waiting ? null : expiresAt === null ? (
        answer('move', 'Start again', 'The confirmation has ended. Start again for a new one.')
      ) : connection.input === false ? (
        answer(
          'code',
          'Enter confirmation code',
          'The code goes to this place. Enter it here once it arrives.'
        )
      ) : connection.input === true && outside ? (
        answer('accept', 'Confirm account', 'Accept only if this is you.')
      ) : connection.input === true && !code ? (
        <p className="text-xs text-fg-muted">Waiting for the code from your outside account.</p>
      ) : null}
    </div>
  );
}

function SecretPanel({ secret, onDone }: { readonly secret: Secret; readonly onDone: () => void }) {
  const [revealed, setRevealed] = useState(false);
  const isKey = secret.channel === undefined;
  const word = isKey ? 'key' : 'code';
  const label = isKey ? 'Connection key' : 'Confirmation code';
  return (
    <section
      className="relative flex flex-col gap-2 rounded-ok border border-info-fg bg-sunken/50 p-3 text-xs"
      aria-label={`${label} (shown once)`}
    >
      <p className="font-bold text-fg-strong">{label} (shown once)</p>
      <p className="text-fg-muted">
        {isKey
          ? 'Copy this key into your program now. It is not shown again after Done or after you leave this page.'
          : 'Send this code from your outside account. Then confirm the account once it appears here.'}
      </p>
      <Switch isSelected={revealed} onChange={setRevealed}>
        {`Reveal ${word}`}
      </Switch>
      {revealed ? (
        <TextField label={label} value={secret.value} autoComplete="off" isReadOnly />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <CopyText value={secret.value} revealed={revealed} size="sm" />
        <Button variant="primary" size="sm" onPress={onDone}>
          Done
        </Button>
      </div>
    </section>
  );
}
