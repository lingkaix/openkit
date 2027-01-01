import { type ReactNode, useState } from 'react';
import {
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  RadioGroup,
  StatusLight,
  Switch,
  Tag,
  TextField,
} from '../../primitives';
import { WorkspaceOfferLabel, workspaceOfferText } from '../account/workspace-offer-label';
import { type CredentialsState, DesktopPairFields } from './MyChannelsPairs';
import {
  addablePrograms,
  basisOf,
  type Channel,
  type Connection,
  connectionLabel,
  connectionOf,
  type Draft,
  type Entered,
  hasOuterSpace,
  isCloseAction,
  named,
  namedOwners,
  ownerKey,
  ownerLabel,
  type PairDialogTarget,
  programName,
  requestOf,
  spelledOut,
  type Target,
  usableConnections,
  type View,
  valuesOf,
  when,
} from './my-channels-model';

/** The number of equal names stands before the free name, for the eye and for a screen reader. */
function Name({ kind, number, name }: { kind: string; number: string | undefined; name: string }) {
  return (
    // The hidden text stays inside its row; without this it makes the document longer than the page.
    <span className="relative min-w-0">
      <span className="sr-only">{named(kind, number, name)}</span>
      <span aria-hidden className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        {number ? <Tag>{`${number} with this name`}</Tag> : null}
        <bdi className="min-w-0 break-words">{name}</bdi>
      </span>
    </span>
  );
}

/** A Workspace of a set; those that the person no longer sees are numbered and never left out. */
function WorkspaceName({
  id,
  among,
  view,
  choice,
}: {
  id: string;
  among: readonly string[];
  view: View;
  choice?: boolean;
}) {
  const visible = view.workspaces.find((workspace) => workspace.id === id);
  if (visible && choice) return <WorkspaceOfferLabel name={visible.name} id={id} />;
  if (visible) return <Name kind="Workspace" number={view.counts.get(id)} name={visible.name} />;
  const unseen = among.filter((other) => !view.workspaces.some((item) => item.id === other));
  const number = unseen.length > 1 ? ` ${unseen.indexOf(id) + 1} of ${unseen.length}` : '';
  return <em className="text-fg-muted">{`Workspace${number} that you can no longer see`}</em>;
}

function Exact({ value }: { readonly value: string }) {
  const characters = spelledOut(value);
  return (
    <>
      <bdi className="whitespace-pre-wrap break-all font-mono text-sm text-fg-strong">{value}</bdi>
      {characters ? (
        <span className="block break-words text-notice-fg">
          Exact characters: <span className="font-mono">{characters}</span>
        </span>
      ) : null}
    </>
  );
}

/** Everything that tells one connection from another, in its row and in every decision about it. */
export function ConnectionFacts({ connection, view }: { connection: Connection; view: View }) {
  const { enabled, ready, input, account } = connection;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-fg-muted">
      <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-fg-strong">
        <Name kind="connection" number={view.counts.get(connection.id)} name={connection.name} />
        <StatusLight size="sm" tone={!enabled ? 'neutral' : ready ? 'positive' : 'notice'}>
          {!enabled ? 'Disabled' : ready ? 'Ready' : 'Not ready'}
        </StatusLight>
      </div>
      <p>
        {programName(connection.program, view)} · <bdi>{ownerLabel(connection.owner, view)}</bdi> ·{' '}
        {input === null ? 'Not connected yet' : input ? 'Send and receive' : 'Send only'}
      </p>
      {account ? (
        <p>
          Account: <Exact value={account} />
        </p>
      ) : null}
    </div>
  );
}

/** Everything that tells one Channel from another, in its row and in every decision about it. */
export function ChannelFacts({ channel, view }: { channel: Channel; view: View }) {
  const { inside, outside, state, expiresAt } = channel;
  const connection = connectionOf(channel, view);
  const number = view.counts.get(channel.id);
  const covered = inside.kind === 'inbox' ? inside.workspaces : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-fg-muted">
      <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-fg-strong">
        {number ? <Tag>{`Channel ${number}`}</Tag> : null}
        {connection ? (
          <Name kind="connection" number={view.counts.get(connection.id)} name={connection.name} />
        ) : (
          <em>Connection not available to you</em>
        )}
        <StatusLight
          size="sm"
          tone={state === 'open' ? 'positive' : state === 'waiting' ? 'notice' : 'neutral'}
        >
          {state === 'open' ? 'Open' : state === 'waiting' ? 'Waiting' : 'Paused'}
        </StatusLight>
      </div>
      {inside.kind === 'agent' ? (
        <p>Connected to an agent. You can only close it here.</p>
      ) : covered === null ? (
        <p>Inbox · All your Workspaces</p>
      ) : (
        <>
          <p>Inbox · Selected Workspaces</p>
          <ul className="flex flex-wrap gap-1.5" aria-label="Included Workspaces">
            {covered.map((id) => (
              <li key={id} className="rounded-ok border border-border px-2 py-0.5 text-fg">
                <WorkspaceName id={id} among={covered} view={view} />
              </li>
            ))}
          </ul>
        </>
      )}
      {outside ? (
        <dl className="flex flex-col gap-1.5">
          <div>
            <dt className="font-bold">Outside sender</dt>
            <dd>
              <Exact value={outside.sender} />
            </dd>
          </div>
          <div>
            <dt className="font-bold">Outside place</dt>
            <dd>
              <Exact value={outside.place} />
            </dd>
          </div>
        </dl>
      ) : null}
      {expiresAt && (connection || state !== 'waiting') ? (
        <p>
          {state === 'waiting' ? 'Confirmation' : 'Access'} valid until {when(expiresAt)}
        </p>
      ) : null}
    </div>
  );
}

function Current({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <section
      aria-label={label}
      className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3"
    >
      <p className="text-xs font-bold text-fg-muted">{label}</p>
      {children}
    </section>
  );
}

const COPY: Partial<Record<Target['kind'], readonly [title: string, submit: string]>> = {
  add: ['Add connection', 'Add connection'],
  edit: ['Edit connection', 'Save changes'],
  key: ['Replace connection key?', 'Replace key'],
  account: ['Declare account change?', 'Confirm account change'],
  remove: ['Remove connection?', 'Remove connection'],
  open: ['Open channel', 'Start confirmation'],
  move: ['Move or start confirmation again', 'Start confirmation'],
  inside: ['Choose Workspaces', 'Save Workspaces'],
  code: ['Enter confirmation code', 'Confirm code'],
  close: ['Close channel?', 'Close channel'],
  'pair-propose': ['Connect two desktop agents', 'Propose pair'],
  'pair-renew': ['Renew send limit', 'Propose new limit'],
  'pair-accept': ['Accept desktop agent pair', 'Accept pair'],
  'pair-confirm': ['Confirm desktop agent pair', 'Confirm this pair'],
  'pair-cancel': ['Cancel proposal?', 'Cancel proposal'],
  'pair-close': ['Close this pair?', 'Close this pair'],
  'pair-restore-authority': ['Restore access?', 'Restore access'],
};

const isPairDialogTarget = (target: Target): target is PairDialogTarget =>
  target.kind === 'pair-propose' ||
  target.kind === 'pair-accept' ||
  target.kind === 'pair-confirm' ||
  target.kind === 'pair-cancel' ||
  target.kind === 'pair-renew' ||
  target.kind === 'pair-close' ||
  target.kind === 'pair-restore-authority';

export function MyChannelsDialog({
  draft: { target, basis, entered, refusal, pendingMessages, reSetup },
  view,
  generation,
  viewerName,
  credentials,
  sending,
  offline,
  blocked,
  onEnter,
  onReview,
  comparison,
  blocker,
  onCloseAndReSetup,
  onCancel,
  onSend,
}: {
  readonly draft: Draft;
  readonly view: View;
  readonly generation: number;
  readonly viewerName: string | null;
  readonly credentials: CredentialsState;
  readonly sending: boolean;
  readonly offline: boolean;
  /** Why nothing can be sent now, or null. */
  readonly blocked: ReactNode;
  readonly onEnter: (change: Entered) => void;
  readonly comparison: ReactNode;
  readonly blocker: ReactNode;
  readonly onReview: () => void;
  readonly onCloseAndReSetup?: () => void;
  readonly onCancel: () => void;
  readonly onSend: () => void;
}) {
  const [pairReady, setPairReady] = useState(false);
  const { kind } = target;
  const [title, submit] = COPY[kind] ?? ['Channels', 'Continue'];
  const now = basisOf(target, view);
  const gone = now === null;
  const changed = !gone && now !== basis;
  const frozen = sending || gone || changed || blocked !== null || Boolean(comparison || blocker);
  const pairTarget = isPairDialogTarget(target);
  const canCloseAndReSetup =
    pendingMessages != null &&
    onCloseAndReSetup != null &&
    target.kind === 'pair-confirm' &&
    (() => {
      const offer = view.list.offers.find(({ id }) => id === target.offer);
      return (
        offer?.replacesId != null &&
        offer.second !== null &&
        view.list.pairs.some(({ id }) => id === offer.replacesId)
      );
    })();
  return (
    <Modal
      isOpen
      isDismissable={!sending}
      onOpenChange={(open) => {
        if (!open && !sending) onCancel();
      }}
    >
      <Dialog title={title} closeLabel={sending ? undefined : 'Close'}>
        {sending ? (
          <InlineAlert
            variant="informative"
            message="Sending your change. Waiting for the answer."
          />
        ) : gone ? (
          <InlineAlert
            variant="notice"
            message="This changed while you were looking and is no longer available."
          />
        ) : changed ? (
          <InlineAlert
            variant="notice"
            message="This changed while you were looking. Below is what is true now, with your entries kept beside it."
            action={
              comparison ? undefined : (
                <Button variant="secondary" size="sm" onPress={onReview}>
                  Review again
                </Button>
              )
            }
          />
        ) : (
          blocked
        )}
        {comparison}
        {blocker}
        {pendingMessages ? (
          <InlineAlert
            message={pendingMessages.message}
            action={
              canCloseAndReSetup ? (
                <Button
                  variant="secondary"
                  size="sm"
                  isDisabled={sending || offline}
                  onPress={onCloseAndReSetup}
                >
                  Close and set up again
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {refusal ? <InlineAlert message={refusal} /> : null}
        {gone ? null : pairTarget ? (
          <DesktopPairFields
            target={target}
            entered={entered}
            view={view}
            generation={generation}
            viewerName={viewerName}
            credentials={credentials}
            reSetup={reSetup}
            frozen={frozen}
            onEnter={onEnter}
            onValidityChange={setPairReady}
          />
        ) : (
          <Fields target={target} entered={entered} view={view} frozen={frozen} onEnter={onEnter} />
        )}
        <DialogFooter>
          <Button variant="secondary" isDisabled={sending} onPress={onCancel}>
            Cancel
          </Button>
          {gone ? null : (
            <Button
              variant={isCloseAction(kind) || kind === 'remove' ? 'negative' : 'primary'}
              isDisabled={
                frozen || (pairTarget && !pairReady) || requestOf(target, entered, view) === null
              }
              onPress={onSend}
            >
              {sending ? 'Working…' : submit}
            </Button>
          )}
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

function Fields({
  target,
  entered,
  view,
  frozen,
  onEnter,
}: {
  readonly target: Target;
  readonly entered: Entered;
  readonly view: View;
  readonly frozen: boolean;
  readonly onEnter: (change: Entered) => void;
}) {
  const { list } = view;
  const { kind } = target;
  const values = valuesOf(target, entered, view);
  const { connection } = values;
  const channel =
    'channel' in target ? list.channels.find(({ id }) => id === target.channel) : undefined;
  const subject =
    'connection' in target
      ? list.connections.find(({ id }) => id === target.connection)
      : undefined;
  const programs = addablePrograms(view);
  const owners = namedOwners(view);
  const offered = usableConnections(view, channel?.inside);
  const choosesConnection = kind === 'open' || kind === 'move';
  const choosesInside = kind === 'open' || kind === 'inside';
  const place = spelledOut(values.place);

  return (
    <>
      {channel ? (
        <Current label="This channel now">
          <ChannelFacts channel={channel} view={view} />
        </Current>
      ) : null}
      {subject ? (
        <Current label="This connection now">
          <ConnectionFacts connection={subject} view={view} />
        </Current>
      ) : null}

      {kind === 'add' ? (
        <p className="text-xs text-fg-muted">
          Whoever runs this program can write messages in the name of each person who confirms a
          channel on it, and can read every message sent through it.
        </p>
      ) : null}
      {kind === 'add' || kind === 'edit' ? (
        <TextField
          label="Name"
          value={values.name}
          onChange={(name) => onEnter({ name })}
          isDisabled={frozen}
        />
      ) : null}
      {kind === 'edit' ? (
        <Switch
          isSelected={values.enabled}
          onChange={(enabled) => onEnter({ enabled })}
          isDisabled={frozen}
        >
          Enabled
        </Switch>
      ) : null}
      {kind === 'add' ? (
        <>
          <RadioGroup
            label="Program"
            value={values.program?.id ?? ''}
            onChange={(program) => onEnter({ program })}
            isDisabled={frozen}
            items={programs.map(({ id, name }) => ({ id, label: name }))}
          />
          {programs.length < list.programs.length ? (
            <p className="text-xs text-fg-muted">
              Programs that need a credential of their service cannot be added here yet.
            </p>
          ) : null}
          <RadioGroup
            label="Who manages this connection"
            value={values.owner ? ownerKey(values.owner) : ''}
            onChange={(owner) => onEnter({ owner })}
            isDisabled={frozen}
            items={owners.map((owner) => {
              const label =
                owner.kind === 'workspace'
                  ? workspaceOfferText(
                      view.workspaces.find(({ id }) => id === owner.id)?.name,
                      owner.id
                    )
                  : ownerLabel(owner, view);
              return {
                id: ownerKey(owner),
                label,
                content: <bdi className="break-words">{label}</bdi>,
              };
            })}
          />
          {owners.length < list.connectionOwners.length ? (
            <p className="text-xs text-fg-muted">
              A new Workspace is not shown yet. Reload the page to use it.
            </p>
          ) : null}
        </>
      ) : null}

      {kind === 'key' ? (
        <p>
          The current key stops working right away. The new key is shown once, in the row of this
          connection.
        </p>
      ) : null}
      {subject && (kind === 'remove' || kind === 'account') ? (
        <Affected connection={subject} view={view} removal={kind === 'remove'} />
      ) : null}

      {choosesConnection ? (
        offered.length ? (
          <RadioGroup
            label="Connection"
            value={connection?.id ?? ''}
            onChange={(chosen) => onEnter({ connection: chosen })}
            isDisabled={frozen}
            items={offered.map((item) => ({
              id: item.id,
              label: connectionLabel(item, view),
              content: (
                <>
                  <Name kind="connection" number={view.counts.get(item.id)} name={item.name} />
                  <bdi className="text-xs text-fg-muted">{ownerLabel(item.owner, view)}</bdi>
                </>
              ),
            }))}
          />
        ) : (
          <InlineAlert
            variant="notice"
            message="No connection is ready for this channel. A connection of a Workspace serves only channels for that Workspace alone."
          />
        )
      ) : null}
      {choosesConnection && connection ? (
        <Current label="Chosen connection">
          <ConnectionFacts connection={connection} view={view} />
        </Current>
      ) : null}
      {choosesConnection && connection?.input === true ? (
        <p className="text-xs text-fg-muted">
          OpenKit shows a code once. You send it from your outside account.
        </p>
      ) : null}
      {choosesConnection && connection?.input === false ? (
        <>
          <TextField
            label="Destination address"
            value={values.place}
            onChange={(value) => onEnter({ place: value })}
            description={
              hasOuterSpace(values.place)
                ? 'Remove the space at the start or the end. The address is used exactly as entered.'
                : 'OpenKit sends a confirmation code there. Enter the code here once it arrives.'
            }
            isInvalid={hasOuterSpace(values.place)}
            isDisabled={frozen}
          />
          {place ? (
            <p className="break-words text-xs text-notice-fg">
              Exact characters: <span className="font-mono">{place}</span>
            </p>
          ) : null}
        </>
      ) : null}

      {choosesInside && connection?.owner.kind === 'workspace' ? (
        <p className="text-xs text-fg-muted">
          This connection serves only <bdi>{ownerLabel(connection.owner, view)}</bdi>.
        </p>
      ) : choosesInside ? (
        <InsideFields values={values} view={view} frozen={frozen} onEnter={onEnter} />
      ) : null}

      {kind === 'code' ? (
        <TextField
          label="Confirmation code"
          value={values.code}
          onChange={(code) => onEnter({ code })}
          autoComplete="off"
          isDisabled={frozen}
        />
      ) : null}
      {kind === 'close' ? (
        <p>Messages stop immediately and the outside access of this channel ends.</p>
      ) : null}
    </>
  );
}

function InsideFields({
  values: { scope, workspaces: chosen },
  view,
  frozen,
  onEnter,
}: {
  readonly values: Pick<ReturnType<typeof valuesOf>, 'scope' | 'workspaces'>;
  readonly view: View;
  readonly frozen: boolean;
  readonly onEnter: (change: Entered) => void;
}) {
  const visible = view.workspaces.map(({ id }) => id);
  const offered = [...chosen.filter((id) => !visible.includes(id)), ...visible];
  return (
    <>
      <RadioGroup
        label="Workspaces included"
        value={scope}
        onChange={(value) => onEnter({ scope: value === 'all' ? 'all' : 'selected' })}
        isDisabled={frozen}
        items={[
          { id: 'all', label: 'All my Workspaces' },
          { id: 'selected', label: 'Selected Workspaces only' },
        ]}
      />
      {scope === 'selected' ? (
        <div className="flex flex-col gap-1.5">
          {offered.length ? null : (
            <p className="text-xs text-fg-muted">No Workspace is available yet.</p>
          )}
          {offered.map((id) => (
            <Switch
              key={id}
              isSelected={chosen.includes(id)}
              isDisabled={frozen}
              onChange={(on) =>
                onEnter({
                  scope: 'selected',
                  workspaces: on ? [...chosen, id] : chosen.filter((other) => other !== id),
                })
              }
            >
              <WorkspaceName id={id} among={chosen} view={view} choice />
            </Switch>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The list holds only the person's own Channels, so a shared connection says what it leaves out. */
function Affected({
  connection,
  view,
  removal,
}: {
  readonly connection: Connection;
  readonly view: View;
  readonly removal: boolean;
}) {
  const mine = view.list.channels.filter((channel) => channel.connection === connection.id);
  const personal = connection.owner.kind === 'user';
  return (
    <>
      <p>
        {removal
          ? 'Every channel on this connection is closed.'
          : 'Every channel on this connection must be confirmed again.'}
        {personal
          ? ''
          : ' This includes channels of other people on it, which are not listed here.'}
      </p>
      {mine.length ? (
        <ul className="flex flex-col gap-2" aria-label="Your channels on this connection">
          {mine.map((channel) => (
            <li key={channel.id} className="rounded-ok border border-separator p-2">
              <ChannelFacts channel={channel} view={view} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-fg-muted">
          {personal ? 'No channel uses it.' : 'You have no channel on it yourself.'}
        </p>
      )}
    </>
  );
}
