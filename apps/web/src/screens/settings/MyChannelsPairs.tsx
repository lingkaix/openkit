import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useCoreClient } from '../../app/core-client';
import {
  Button,
  InlineAlert,
  Menu,
  type MenuItem,
  RadioGroup,
  Skeleton,
  StatusLight,
  Tag,
  TextField,
} from '../../primitives';
import { accountGeneration } from '../account/generation';
import { workspaceOfferText } from '../account/workspace-offer-label';
import {
  canPausePair,
  canRestorePairAuthority,
  canResumePair,
  type DesktopGrant,
  type DesktopOffer,
  type DesktopPair,
  defaultDesktopGrantId,
  type Entered,
  grantLabel,
  grantsForWorkspace,
  hasMemberPause,
  isPairPaused,
  memberNameCounts,
  named,
  offerLabel,
  type PairDialogTarget,
  pairLabel,
  pairMyEnd,
  pairOtherEnd,
  parseSendLimit,
  type ReSetupPrefill,
  type Target,
  type View,
  valuesOf,
  type WorkspaceMember,
  when,
} from './my-channels-model';

export interface CredentialsState {
  readonly status: 'loading' | 'error' | 'ready';
  readonly retry: () => void;
}

/** Navigates inside the App when mounted in a router, or renders a plain link in standalone tests. */
export function InAppLink({ to, children }: { readonly to: string; readonly children: ReactNode }) {
  const inRouter = useInRouterContext();
  const className = 'font-medium text-accent underline underline-offset-2';
  return inRouter ? (
    <Link to={to} className={className}>
      {children}
    </Link>
  ) : (
    <a href={to} className={className}>
      {children}
    </a>
  );
}

function WorkspaceText({ id, view }: { readonly id: string; readonly view: View }) {
  const visible = view.workspaces.find((workspace) => workspace.id === id);
  const number = view.counts.get(id);
  if (!visible) return <em className="text-fg-muted">Workspace that you can no longer see</em>;
  return (
    <span className="relative min-w-0">
      <span className="sr-only">{named('Workspace', number, visible.name)}</span>
      <span aria-hidden className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        {number ? <Tag>{`${number} with this name`}</Tag> : null}
        <bdi className="min-w-0 break-words">{visible.name}</bdi>
      </span>
    </span>
  );
}

function PersonText({
  userId,
  displayName,
  viewerId,
  viewerName,
}: {
  readonly userId: string;
  readonly displayName?: string | null;
  readonly viewerId: string;
  readonly viewerName: string | null;
}) {
  if (userId === viewerId) {
    const ownName = displayName?.trim() || viewerName?.trim() || null;
    return (
      <span className="break-all">
        {ownName ? `${ownName} (you)` : 'You'}{' '}
        <span className="font-mono text-fg-muted">({userId})</span>
      </span>
    );
  }
  const peerName = displayName?.trim() || null;
  if (peerName) {
    return (
      <span className="break-words text-fg-strong">
        <bdi>{peerName}</bdi> <span className="break-all font-mono text-fg-muted">({userId})</span>
      </span>
    );
  }
  return <span className="break-all font-mono text-fg-strong">{userId}</span>;
}

function GrantText({
  grantId,
  isMine,
  grants,
}: {
  readonly grantId: string;
  readonly isMine: boolean;
  readonly grants: readonly DesktopGrant[];
}) {
  const matched = isMine ? grants.find((grant) => grant.id === grantId) : undefined;
  return matched ? (
    <span className="break-all text-fg-strong">{grantLabel(matched)}</span>
  ) : (
    <span className="break-all font-mono text-fg-strong">{grantId}</span>
  );
}

function PairDisclosures() {
  return (
    <div className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted">
      <p>
        Both agents share this limit. A message counts when OpenKit accepts it, even if the other
        agent never receives it. Checking for messages does not count.
      </p>
      <p>
        Each agent can collect messages addressed to it. Neither agent gets access to other
        conversations or permission to approve requests.
      </p>
      <p>
        OpenKit shows a message to the receiving agent at most once and removes the text when
        receipt is confirmed, delivery is refused, or the pair closes. If delivery is not known,
        OpenKit keeps the text until the outcome is known or the pair closes. OpenKit keeps a record
        that a message was sent, without its text.
      </p>
      <p>Changing either agent or the limit requires both of you to confirm again.</p>
    </div>
  );
}

/** Shows the exact Core-reported facts of one confirmed desktop-agent pair. */
export function pairStatus(pair: DesktopPair) {
  if (pair.pausedBy === 'both') return 'Paused by both';
  if (pair.pausedBy === 'you') return 'Paused by you';
  if (pair.pausedBy === 'peer') return 'Paused by other member';
  if (isPairPaused(pair)) return 'Paused';
  return pair.remaining === 0 ? 'Limit reached' : 'Open';
}

export function DesktopPairFacts({
  pair,
  view,
  viewerName,
}: {
  readonly pair: DesktopPair;
  readonly view: View;
  readonly viewerName: string | null;
}) {
  const number = view.counts.get(`pair:${pair.id}`);
  const mine = pairMyEnd(pair, view.user);
  const other = pairOtherEnd(pair, view.user);
  const exhausted = pair.remaining === 0;
  const hold = pair.pausedBy;
  const memberPaused = hasMemberPause(pair);
  const paused = isPairPaused(pair);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-fg-muted">
      <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-fg-strong">
        <Tag>{number ? `Desktop agent pair ${number}` : 'Desktop agent pair'}</Tag>
        <WorkspaceText id={pair.workspaceId} view={view} />
        <StatusLight size="sm" tone={paused ? 'neutral' : exhausted ? 'notice' : 'positive'}>
          {pairStatus(pair)}
        </StatusLight>
      </div>
      <dl className="flex flex-col gap-1">
        <div>
          <dt className="inline font-bold">Your account: </dt>
          <dd className="inline">
            <PersonText
              userId={mine.user}
              displayName={mine.displayName}
              viewerId={view.user}
              viewerName={viewerName}
            />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Your agent: </dt>
          <dd className="inline">
            <GrantText grantId={mine.grant} isMine grants={view.grants} />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Other member: </dt>
          <dd className="inline">
            <PersonText
              userId={other.user}
              displayName={other.displayName}
              viewerId={view.user}
              viewerName={viewerName}
            />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Other agent: </dt>
          <dd className="inline">
            <GrantText grantId={other.grant} isMine={false} grants={view.grants} />
          </dd>
        </div>
      </dl>
      <p className="text-fg-strong">
        Sends remaining: {pair.remaining} of {pair.sendLimit}.
      </p>
      {hold === 'you' ? (
        <p className="text-fg-muted">Paused by you. Resume to lift your pause.</p>
      ) : hold === 'peer' ? (
        <p className="text-fg-muted">Paused by the other member. Only they can lift their pause.</p>
      ) : hold === 'both' ? (
        <p className="text-fg-muted">
          Paused by both you and the other member. Each member can lift only their own pause.
        </p>
      ) : null}
      {memberPaused ? (
        <p className="text-fg-muted">
          Sending, collecting messages, and changes are stopped while paused. Each member who paused
          it must resume it before either end or the send limit can change.
        </p>
      ) : null}
      {exhausted ? (
        <p className="text-notice-fg">
          The agents have used all the sends. Both members must confirm a new limit to continue.
          {!paused && pair.problem === null ? ' Collecting pending messages is still allowed.' : ''}
        </p>
      ) : null}
      {pair.uncertain > 0 ? (
        <p className="text-notice-fg">
          Delivery outcome is not known for {pair.uncertain}{' '}
          {pair.uncertain === 1 ? 'message' : 'messages'}. OpenKit will not show the text again.
        </p>
      ) : null}
      {pair.expiresAt ? <p>Access valid until {when(pair.expiresAt)}</p> : null}
    </div>
  );
}

/** Shows the exact Core-reported facts of one pending two-party desktop pair proposal. */
export function DesktopOfferFacts({
  offer,
  view,
  viewerName,
}: {
  readonly offer: DesktopOffer;
  readonly view: View;
  readonly viewerName: string | null;
}) {
  const number = view.counts.get(`offer:${offer.id}`);
  const readyToConfirm = offer.second !== null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-fg-muted">
      <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-fg-strong">
        <Tag>
          {offer.replacesId
            ? number
              ? `Pair renewal ${number}`
              : 'Pair renewal'
            : number
              ? `Desktop agent pair ${number}`
              : 'Desktop agent pair'}
        </Tag>
        <WorkspaceText id={offer.workspaceId} view={view} />
        <StatusLight size="sm" tone="notice">
          {readyToConfirm ? 'Waiting for final confirmation' : 'Waiting for acceptance'}
        </StatusLight>
      </div>
      <dl className="flex flex-col gap-1">
        <div>
          <dt className="inline font-bold">Proposing member: </dt>
          <dd className="inline">
            <PersonText
              userId={offer.first.user}
              displayName={offer.first.displayName}
              viewerId={view.user}
              viewerName={viewerName}
            />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Proposing agent: </dt>
          <dd className="inline">
            <GrantText
              grantId={offer.first.grant}
              isMine={offer.first.user === view.user}
              grants={view.grants}
            />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Other member: </dt>
          <dd className="inline">
            <PersonText
              userId={offer.peerUser}
              displayName={offer.second?.displayName ?? offer.peerDisplayName}
              viewerId={view.user}
              viewerName={viewerName}
            />
          </dd>
        </div>
        <div>
          <dt className="inline font-bold">Other agent: </dt>
          <dd className="inline">
            {offer.second ? (
              <GrantText
                grantId={offer.second.grant}
                isMine={offer.second.user === view.user}
                grants={view.grants}
              />
            ) : (
              <span>Waiting for the other member to choose their agent.</span>
            )}
          </dd>
        </div>
      </dl>
      <p className="text-fg-strong">Total sends before renewal: {offer.sendLimit}.</p>
      <p>Waiting for both members to confirm. Proposal expires {when(offer.expiresAt)}.</p>
    </div>
  );
}

export function DesktopPairRow({
  pair,
  view,
  viewerName,
  locked,
  offline,
  onStart,
}: {
  readonly pair: DesktopPair;
  readonly view: View;
  readonly viewerName: string | null;
  readonly locked: boolean;
  readonly offline: boolean;
  readonly onStart: (target: Target) => void;
}) {
  const label = pairLabel(pair, view);
  const isOwner = pair.owner === view.user;
  const memberPaused = hasMemberPause(pair);
  const item = (key: string, text: string): MenuItem => ({
    id: key,
    label: text,
    isDisabled: locked,
  });
  const menuItems: MenuItem[] = [
    ...(canPausePair(pair) ? [item('pair-pause', 'Pause')] : []),
    ...(canResumePair(pair) ? [item('pair-resume', 'Resume')] : []),
    ...(canRestorePairAuthority(pair, view.user)
      ? [item('pair-restore-authority', 'Restore access')]
      : []),
    ...(!memberPaused && isOwner ? [item('pair-renew', 'Renew limit')] : []),
    { id: 'pair-close', label: 'Close this pair', isDisabled: offline },
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <DesktopPairFacts pair={pair} view={view} viewerName={viewerName} />
        <Menu
          icon="more"
          label={`Actions for ${label}`}
          onAction={(kind) =>
            onStart({
              kind: kind as
                | 'pair-pause'
                | 'pair-resume'
                | 'pair-restore-authority'
                | 'pair-renew'
                | 'pair-close',
              pair: pair.id,
            })
          }
          items={menuItems}
        />
      </div>
      {pair.problem ? <InlineAlert variant="notice" message={pair.problem} /> : null}
      {pair.remaining === 0 && isOwner && !memberPaused ? (
        <div className="flex flex-wrap items-center gap-3 text-xs text-fg-muted">
          <Button
            variant="primary"
            size="sm"
            aria-label={`Renew limit: ${label}`}
            isDisabled={locked}
            onPress={() => onStart({ kind: 'pair-renew', pair: pair.id })}
          >
            Renew limit
          </Button>
          <span>Propose a new shared send limit for both members to confirm.</span>
        </div>
      ) : null}
    </div>
  );
}

export function DesktopOfferRow({
  offer,
  view,
  viewerName,
  credentials,
  locked,
  offline,
  onStart,
}: {
  readonly offer: DesktopOffer;
  readonly view: View;
  readonly viewerName: string | null;
  readonly credentials: CredentialsState;
  readonly locked: boolean;
  readonly offline: boolean;
  readonly onStart: (target: Target) => void;
}) {
  const label = offerLabel(offer, view);
  const canAccept = offer.peerUser === view.user && offer.second === null;
  const canConfirm = offer.owner === view.user && offer.second !== null;
  const missingAgent =
    canAccept &&
    credentials.status === 'ready' &&
    grantsForWorkspace(view.grants, offer.workspaceId).filter((g) => g.id !== offer.first.grant)
      .length === 0;
  return (
    <div className="flex flex-col gap-3">
      <DesktopOfferFacts offer={offer} view={view} viewerName={viewerName} />
      {missingAgent ? (
        <InlineAlert
          variant="notice"
          message={
            view.grants.length === 0
              ? 'You do not have a desktop agent connected yet. Connect one to accept this pair.'
              : 'None of your connected desktop agents covers this Workspace yet.'
          }
          action={<InAppLink to="/settings/access-tokens">Open Credentials</InAppLink>}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        {canAccept ? (
          <Button
            variant="primary"
            size="sm"
            aria-label={`Accept pair: ${label}`}
            isDisabled={locked}
            onPress={() => onStart({ kind: 'pair-accept', offer: offer.id })}
          >
            Accept pair
          </Button>
        ) : null}
        {canConfirm ? (
          <Button
            variant="primary"
            size="sm"
            aria-label={`Confirm this pair: ${label}`}
            isDisabled={locked}
            onPress={() => onStart({ kind: 'pair-confirm', offer: offer.id })}
          >
            Confirm this pair
          </Button>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Cancel proposal: ${label}`}
          isDisabled={offline}
          onPress={() => onStart({ kind: 'pair-cancel', offer: offer.id })}
        >
          Cancel proposal
        </Button>
        {!canAccept && !canConfirm ? (
          <span>
            {offer.second === null
              ? 'Waiting for the other member to choose their agent and accept.'
              : 'Waiting for the other member to confirm this pair.'}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Shows the caller's connected desktop agents for a Workspace, or leads them to Credentials. */
function AgentGrantPicker({
  grants,
  totalGrants,
  value,
  staleSelection = false,
  credentials,
  frozen,
  onChange,
}: {
  readonly grants: readonly DesktopGrant[];
  readonly totalGrants: number;
  readonly value: string;
  readonly staleSelection?: boolean;
  readonly credentials: CredentialsState;
  readonly frozen: boolean;
  readonly onChange: (grantId: string) => void;
}) {
  if (credentials.status === 'loading') return <Skeleton lines={2} />;
  if (credentials.status === 'error') {
    return (
      <InlineAlert
        message="Couldn't load your connected desktop agents."
        onRetry={credentials.retry}
      />
    );
  }
  if (grants.length === 0) {
    return (
      <InlineAlert
        variant="notice"
        message={
          totalGrants === 0
            ? 'You do not have a desktop agent connected yet. Connect a desktop client to this server’s /mcp address or create a client token in Credentials, then come back here.'
            : 'None of your connected desktop agents has access to this Workspace. Connect an agent for this Workspace in Credentials, then come back here.'
        }
        action={<InAppLink to="/settings/access-tokens">Open Credentials</InAppLink>}
      />
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {staleSelection ? (
        <InlineAlert
          variant="notice"
          message="Your selected desktop agent is no longer available. Choose an available desktop agent."
        />
      ) : null}
      <RadioGroup
        label="Your desktop agent"
        value={value}
        onChange={onChange}
        isDisabled={frozen}
        items={grants.map((grant) => ({
          id: grant.id,
          label: grantLabel(grant),
        }))}
      />
    </div>
  );
}

/** Dialog fields for proposing, accepting, confirming, renewing, cancelling or closing a desktop pair. */
export function DesktopPairFields({
  target,
  entered,
  view,
  generation,
  viewerName,
  credentials,
  reSetup,
  frozen,
  onEnter,
  onValidityChange,
}: {
  readonly target: PairDialogTarget;
  readonly entered: Entered;
  readonly view: View;
  readonly generation: number;
  readonly viewerName: string | null;
  readonly credentials: CredentialsState;
  readonly reSetup?: ReSetupPrefill | null;
  readonly frozen: boolean;
  readonly onEnter: (change: Entered) => void;
  readonly onValidityChange: (ready: boolean) => void;
}) {
  const { operations } = useCoreClient();
  const values = valuesOf(target, entered, view);
  const { kind } = target;
  const offer =
    'offer' in target ? view.list.offers.find(({ id }) => id === target.offer) : undefined;
  const pair = 'pair' in target ? view.list.pairs.find(({ id }) => id === target.pair) : undefined;
  const needsMembers = kind === 'pair-propose' && values.workspaceId !== '';

  const membersQuery = useQuery<readonly WorkspaceMember[]>({
    queryKey: ['settings', 'my-channels-members', generation, view.user, values.workspaceId],
    enabled: needsMembers,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await operations['workspace.member-list'](
        { workspaceId: values.workspaceId },
        { signal }
      );
      signal.throwIfAborted();
      if (generation !== accountGeneration()) throw new Error('The account changed.');
      return response.items;
    },
  });

  const peerMembers = (membersQuery.data ?? []).filter(
    (member) => member.status === 'active' && member.userId !== view.user
  );
  const duplicatePeerCounts = memberNameCounts(peerMembers);
  const limitTyped = values.sendLimit.trim() !== '';
  const limitValid = parseSendLimit(values.sendLimit) !== null;

  const isReady = (() => {
    if (kind === 'pair-propose') {
      return (
        credentials.status === 'ready' &&
        membersQuery.isSuccess &&
        peerMembers.some((member) => member.userId === values.peerUserId)
      );
    }
    if (kind === 'pair-accept' || kind === 'pair-renew') {
      return credentials.status === 'ready';
    }
    return true;
  })();

  useEffect(() => {
    onValidityChange(isReady);
  }, [isReady, onValidityChange]);

  useEffect(() => {
    if (
      (kind === 'pair-accept' || kind === 'pair-renew' || kind === 'pair-propose') &&
      credentials.status === 'ready' &&
      values.workspaceId !== '' &&
      // A reviewed agent stays pinned even when it disappears from the eligible list.
      !entered.grantId &&
      values.defaultGrantId !== ''
    ) {
      onEnter({ grantId: values.defaultGrantId });
    }
  }, [
    credentials.status,
    entered.grantId,
    kind,
    onEnter,
    values.defaultGrantId,
    values.workspaceId,
  ]);

  if (kind === 'pair-close') {
    return (
      <>
        {pair ? (
          <section
            aria-label="This pair now"
            className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
          >
            <p className="text-xs font-bold text-fg-muted">This pair now</p>
            <DesktopPairFacts pair={pair} view={view} viewerName={viewerName} />
          </section>
        ) : null}
        <p>Closing removes all remaining text, including messages whose delivery is unknown.</p>
        {reSetup ? (
          <p className="text-xs text-fg-muted">
            After closing, OpenKit will prefill a new proposal with your agent, the other member
            (previous agent <span className="font-mono">{reSetup.previousPeerGrantId}</span>), and
            limit {reSetup.sendLimit}. Both members must confirm again.
          </p>
        ) : null}
      </>
    );
  }

  if (kind === 'pair-restore-authority') {
    return (
      <>
        {pair ? (
          <section
            aria-label="This pair now"
            className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
          >
            <p className="text-xs font-bold text-fg-muted">This pair now</p>
            <DesktopPairFacts pair={pair} view={view} viewerName={viewerName} />
          </section>
        ) : null}
        <p>
          Restores access for this pair without changing active pauses or the remaining send limit.
        </p>
      </>
    );
  }

  if (kind === 'pair-cancel') {
    return (
      <>
        {offer ? (
          <section
            aria-label="This proposal now"
            className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
          >
            <p className="text-xs font-bold text-fg-muted">This proposal now</p>
            <DesktopOfferFacts offer={offer} view={view} viewerName={viewerName} />
          </section>
        ) : null}
        <p>
          {offer?.replacesId
            ? 'Cancelling this renewal proposal ends the proposal only. The existing pair is unchanged.'
            : 'Cancelling this proposal ends it before any pair is activated.'}
        </p>
      </>
    );
  }

  if (kind === 'pair-confirm') {
    return (
      <>
        {offer ? (
          <section
            aria-label="Pair to confirm"
            className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
          >
            <p className="text-xs font-bold text-fg-muted">Pair to confirm</p>
            <DesktopOfferFacts offer={offer} view={view} viewerName={viewerName} />
          </section>
        ) : null}
        <PairDisclosures />
      </>
    );
  }

  if (kind === 'pair-accept') {
    return (
      <>
        {offer ? (
          <section
            aria-label="Proposed pair"
            className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
          >
            <p className="text-xs font-bold text-fg-muted">Proposed pair</p>
            <DesktopOfferFacts offer={offer} view={view} viewerName={viewerName} />
          </section>
        ) : null}
        <AgentGrantPicker
          grants={values.eligibleGrants}
          totalGrants={view.grants.length}
          value={values.grantId}
          staleSelection={values.grantUnavailable}
          credentials={credentials}
          frozen={frozen}
          onChange={(grantId) => onEnter({ grantId })}
        />
        <PairDisclosures />
      </>
    );
  }

  // pair-propose and pair-renew
  return (
    <>
      {kind === 'pair-propose' ? (
        <>
          <p className="text-xs text-fg-muted">
            Choose your agent and the other member. They choose their own agent. Both of you must
            confirm the same pair and send limit.
          </p>
          {reSetup ? (
            <section
              aria-label="Prefilled from previous pair"
              className="flex flex-col gap-1 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
            >
              <p className="font-bold text-fg-strong">Set up again from previous pair</p>
              <p>
                Prefilled with your previous agent (
                <span className="font-mono">{reSetup.grantId}</span>), the other member, and limit{' '}
                {reSetup.sendLimit}. Previous agent of the other member:{' '}
                <span className="font-mono">{reSetup.previousPeerGrantId}</span>. Both members must
                confirm again.
              </p>
            </section>
          ) : null}
        </>
      ) : pair ? (
        <section
          aria-label="Pair to renew"
          className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
        >
          <p className="text-xs font-bold text-fg-muted">Pair to renew</p>
          <DesktopPairFacts pair={pair} view={view} viewerName={viewerName} />
        </section>
      ) : null}

      {kind === 'pair-propose' ? (
        view.workspaces.length === 0 ? (
          <InlineAlert
            variant="notice"
            message="No Workspace is available yet. Join or create a shared Workspace first."
            action={<InAppLink to="/settings/account">Open Account</InAppLink>}
          />
        ) : (
          <RadioGroup
            label="Workspace"
            value={values.workspaceId}
            onChange={(workspaceId) =>
              onEnter({
                workspaceId,
                peerUserId: '',
                grantId:
                  credentials.status === 'ready'
                    ? defaultDesktopGrantId(target, view, workspaceId)
                    : undefined,
              })
            }
            isDisabled={frozen}
            items={view.workspaces.map((workspace) => {
              const offer = workspaceOfferText(workspace.name, workspace.id);
              return {
                id: workspace.id,
                label: offer,
                content: offer,
              };
            })}
          />
        )
      ) : null}

      {kind === 'pair-propose' && values.workspaceId ? (
        membersQuery.isPending ? (
          <Skeleton lines={2} />
        ) : membersQuery.isError ? (
          <InlineAlert
            message="Couldn't load the members of this Workspace."
            onRetry={() => void membersQuery.refetch()}
          />
        ) : peerMembers.length === 0 ? (
          <InlineAlert
            variant="notice"
            message="No other active member is in this Workspace yet. Invite another member before connecting two desktop agents."
            action={<InAppLink to="/settings/account">Open Account</InAppLink>}
          />
        ) : (
          <RadioGroup
            label="Other member"
            value={values.peerUserId}
            onChange={(peerUserId) => onEnter({ peerUserId })}
            isDisabled={frozen}
            items={peerMembers.map((member) => {
              const peerName = member.displayName?.trim() || null;
              const duplicate = duplicatePeerCounts.get(member.userId);
              if (!peerName) {
                return {
                  id: member.userId,
                  label: member.isOwner ? `${member.userId} (Owner)` : member.userId,
                };
              }
              const accessibleLabel = [
                named('member', duplicate, peerName),
                member.isOwner ? '(Owner)' : null,
                `(${member.userId})`,
              ]
                .filter(Boolean)
                .join(' ');
              return {
                id: member.userId,
                label: accessibleLabel,
                content: (
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                    {duplicate ? <Tag>{`${duplicate} with this name`}</Tag> : null}
                    <bdi className="min-w-0 break-words font-medium text-fg-strong">{peerName}</bdi>
                    {member.isOwner ? <span className="text-xs text-fg-muted">(Owner)</span> : null}
                    <span className="break-all font-mono text-xs text-fg-muted">
                      ({member.userId})
                    </span>
                  </span>
                ),
              };
            })}
          />
        )
      ) : null}

      {values.workspaceId || credentials.status !== 'ready' || view.grants.length === 0 ? (
        <AgentGrantPicker
          grants={values.workspaceId ? values.eligibleGrants : view.grants}
          totalGrants={view.grants.length}
          value={values.grantId}
          staleSelection={values.grantUnavailable}
          credentials={credentials}
          frozen={frozen}
          onChange={(grantId) => onEnter({ grantId })}
        />
      ) : null}

      <TextField
        label="Total sends before renewal"
        inputMode="numeric"
        value={values.sendLimit}
        onChange={(sendLimit) => onEnter({ sendLimit })}
        description={
          limitTyped && !limitValid
            ? 'Enter a whole number of at least 1.'
            : 'Enter the shared total of sends before renewal. There is no preset limit.'
        }
        isInvalid={limitTyped && !limitValid}
        isDisabled={frozen}
      />

      <PairDisclosures />
    </>
  );
}
