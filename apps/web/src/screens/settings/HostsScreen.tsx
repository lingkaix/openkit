import type { NanoHostTransportTokenRecord, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  InlineAlert,
  ListRow,
  Modal,
  Page,
  PageHeader,
  Picker,
  RadioGroup,
  Skeleton,
  StatusLight,
  type StatusTone,
  Switch,
  TextField,
} from '../../primitives';
import { credentialsKey, useAccountCredentials } from '../account/session';

type Token = NanoHostTransportTokenRecord;
type HostFacts = OperationOutput<'nanohost.fence-read'>;
type Ends = HostFacts['ends'];
type TurnOnHost = Ends['turns']['items'][number];
type Slot = 'A' | 'B';

/** What a person chooses for a Token that NanoCore writes. */
type TokenChoice = { targetSlot: Slot; expiresAt: string };

/** One thing that an administrator asks of a Host. Only the last one can be sent again. */
type Action =
  | ({ kind: 'issue' } & TokenChoice)
  | { kind: 'rotate' | 'abort'; tokenId: string }
  | { kind: 'decommission' }
  | { kind: 'fence'; expectedRevision: number; requestId: string };

const HOSTS_KEY = ['settings', 'hosts'] as const;
const DAY_MS = 86_400_000;
const LIFETIMES = [30, 90, 365].map((days) => ({ id: String(days), label: `${days} days` }));
const HOST_STATE: Record<HostFacts['state'], { tone: StatusTone; label: string }> = {
  online: { tone: 'positive', label: 'Online' },
  unreachable: { tone: 'notice', label: 'Not reachable' },
  fenced: { tone: 'neutral', label: 'Ended for good' },
};

const localTime = (at: string) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const countOf = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** NanoCore refused it. After any other failure nobody can say yet whether it was done. */
const isRefusal = (error: unknown): error is ApiCallError =>
  error instanceof ApiCallError && error.status < 500;
const isAccessDenied = (error: unknown) =>
  error instanceof ApiCallError && (error.status === 401 || error.status === 403);

/** The Hosts that this server knows, their Tokens, and the decisions that only a signed-in administrator can take. */
export function HostsScreen() {
  const { inventory, current } = useAccountCredentials(true);
  const tokens = (inventory.data?.items ?? [])
    .flatMap((item) => (item.kind === 'nanohost-transport' ? [item.record] : []))
    .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  const hostIds = [...new Set(tokens.map((token) => token.ownerNanoHostIdentityId))];
  const denied = inventory.data
    ? !inventory.data.canManageServerCredentials
    : isAccessDenied(inventory.error);
  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Hosts"
        subtitle="The machines that run Sandboxes for this server, and the Tokens that they sign in with."
      />
      {denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Only a server administrator can see and change Hosts."
        />
      ) : inventory.isPending ? (
        <Skeleton lines={6} />
      ) : (
        <>
          {inventory.isError ? (
            <InlineAlert
              message="Couldn't read the Tokens of the Hosts."
              onRetry={() => void inventory.refetch()}
            />
          ) : null}
          {inventory.data && hostIds.length === 0 ? (
            <EmptyState
              icon="connect"
              title="No Host is enrolled"
              hint="A Host gets its first Token when you enroll it, so it cannot appear here before."
            />
          ) : null}
          {hostIds.map((hostId) => (
            <HostCard
              key={hostId}
              hostId={hostId}
              tokens={tokens.filter((token) => token.ownerNanoHostIdentityId === hostId)}
              isCurrent={current !== undefined}
            />
          ))}
          <EnrollHost isCurrent={current !== undefined} />
        </>
      )}
    </Page>
  );
}

/** The first Token of the Host that the configuration names, or its first one after it was signed out. */
function EnrollHost({ isCurrent }: { isCurrent: boolean }) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const connection = useConnection();
  const [isOpen, setOpen] = useState(false);
  const enroll = useMutation({
    retry: false,
    mutationFn: (input: { hostId: string } & TokenChoice) =>
      client.operations['nanohost.enroll'](input),
    onSettled: () =>
      Promise.all([
        cache.invalidateQueries({ queryKey: credentialsKey, exact: true }),
        cache.invalidateQueries({ queryKey: HOSTS_KEY }),
      ]),
  });
  const isBusy = !isCurrent || connection.failed || enroll.isPending;
  return (
    <section
      className="flex min-w-0 flex-col items-start gap-3 text-sm text-fg"
      aria-label="Enroll a Host"
    >
      <h2 className="text-lg font-heading text-fg-strong">Enroll a Host</h2>
      <p>
        For a new Host, or for one that was signed out. First name it as nanohost.identityId in the
        server configuration and restart NanoCore.
      </p>
      {enroll.isSuccess ? (
        <InlineAlert
          variant="positive"
          message={`NanoCore enrolled ${enroll.data.identityId} and wrote its Token into the credential file of slot ${enroll.data.targetSlot}. Start openkit-nanohost.service on its machine.`}
        />
      ) : enroll.isError ? (
        <InlineAlert
          message={
            enroll.error instanceof ApiCallError && enroll.error.code === 'nanohost_host_mismatch'
              ? enroll.error.message
              : `${
                  isRefusal(enroll.error)
                    ? enroll.error.message
                    : 'Nobody can say yet whether NanoCore did this.'
                } When the Host appears above with a Token, it is enrolled. NanoCore does not overwrite a credential file: when the slot still has one, choose the other slot or remove the file on the machine of NanoCore.`
          }
        />
      ) : null}
      <Modal
        isOpen={isOpen}
        onOpenChange={setOpen}
        trigger={
          <Button variant="secondary" isDisabled={isBusy}>
            Enroll a Host
          </Button>
        }
      >
        <EnrollDialog
          isBusy={isBusy}
          onConfirm={(choice) => {
            setOpen(false);
            enroll.mutate(choice);
          }}
        />
      </Modal>
    </section>
  );
}

/** Asks the administrator to type the configured Host name before enrolling it. */
function EnrollDialog({
  isBusy,
  onConfirm,
}: {
  isBusy: boolean;
  onConfirm: (choice: { hostId: string } & TokenChoice) => void;
}) {
  const [hostId, setHostId] = useState('');
  const trimmedHostId = hostId.trim();
  return (
    <TokenDialog
      title="Enroll the Host?"
      confirm="Enroll the Host"
      isBusy={isBusy || trimmedHostId.length === 0}
      onConfirm={(choice) => onConfirm({ hostId: trimmedHostId, ...choice })}
    >
      <p>
        Type the name of the Host from nanohost.identityId in the server configuration. NanoCore
        checks that it matches and writes the first Token into a credential file of the Host without
        showing it.
      </p>
      <TextField
        label="Name of the Host"
        description="Must match nanohost.identityId in the server configuration."
        value={hostId}
        onChange={setHostId}
        isRequired
      />
    </TokenDialog>
  );
}

function HostCard({
  hostId,
  tokens,
  isCurrent,
}: {
  hostId: string;
  tokens: Token[];
  /** False while the Tokens are read again, or when that failed: then nobody decides on them. */
  isCurrent: boolean;
}) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const connection = useConnection();
  const hostKey = [...HOSTS_KEY, hostId];
  const [open, setOpen] = useState<string>();
  const read = useQuery({
    queryKey: hostKey,
    queryFn: ({ signal }) => client.operations['nanohost.fence-read']({ hostId }, { signal }),
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const act = useMutation({
    retry: false,
    mutationFn: async (action: Action): Promise<string> => {
      switch (action.kind) {
        case 'issue': {
          const { targetSlot, expiresAt } = action;
          const { record } = await client.operations['nanohost.token-issue']({
            hostId,
            targetSlot,
            expiresAt,
          });
          return `NanoCore wrote a new Token for ${record.ownerNanoHostIdentityId} into the credential file of slot ${targetSlot}. It is valid until ${localTime(record.expiresAt)}. ${NEXT_CONNECTION}`;
        }
        case 'rotate': {
          const { targetSlot, record, rotatedRecord } = await client.operations[
            'nanohost.token-rotate'
          ]({ tokenId: action.tokenId });
          const until = rotatedRecord.rotationOverlapExpiresAt;
          return `NanoCore wrote the new Token into the credential file of slot ${targetSlot}. It is valid until ${localTime(record.expiresAt)}, like the old one.${until ? ` The old Token works until ${localTime(until)}.` : ''} ${NEXT_CONNECTION}`;
        }
        case 'abort': {
          const { predecessor } = await client.operations['nanohost.token-rotation-abort']({
            tokenId: action.tokenId,
          });
          const { status, expiresAt, revokedAt } = predecessor;
          if (status === 'active' && !isPast(expiresAt))
            return `The new Token is ended. The old Token works until ${localTime(expiresAt)}.`;
          // NanoCore does not bring back a Token that somebody ended, or that expired.
          const why = revokedAt
            ? `it was ended ${localTime(revokedAt)}`
            : `it expired ${localTime(expiresAt)}`;
          return `The new Token is ended. The old Token does not work either: ${why}. Issue a new Token.`;
        }
        case 'decommission': {
          const { revokedTokenCount } = await client.operations['nanohost.decommission']({
            hostId,
          });
          return `This Host is signed out. NanoCore ended ${countOf(revokedTokenCount, 'Token', 'Tokens')} and cleared both credential files. ${AFTER_DECOMMISSION}`;
        }
        case 'fence': {
          const { expectedRevision, requestId } = action;
          const { fencedAt } = await client.operations['nanohost.fence'](
            { hostId, expectedRevision, machineCannotRunAgain: true },
            { requestId }
          );
          return `This Host was ended for good at ${localTime(fencedAt)}. ${AFTER_FENCE}`;
        }
      }
    },
    // Each of them can fail half way, so the page reads what is true now after every answer.
    onSettled: () =>
      Promise.all([
        cache.invalidateQueries({ queryKey: credentialsKey, exact: true }),
        cache.invalidateQueries({ queryKey: hostKey, exact: true }),
      ]),
  });

  const facts = read.data;
  const neverConnected =
    !facts && read.error instanceof ApiCallError && read.error.code === 'not_found';
  const isBusy =
    !isCurrent || connection.failed || act.isPending || read.isFetching || read.isRefetchError;
  const isEnded = facts?.state === 'fenced';
  const canIssue = neverConnected || (facts?.isConfigured === true && !isEnded);
  const canChange = facts?.isConfigured === true && !isEnded;
  const dialog = (name: string, label: string, content: ReactNode, isDisabled = false) => (
    <Modal
      size="L"
      isOpen={open === name && !act.isPending}
      onOpenChange={(isOpen) => setOpen(isOpen ? name : undefined)}
      trigger={
        <Button size="sm" variant="secondary" isDisabled={isBusy || isDisabled}>
          {label}
        </Button>
      }
    >
      {content}
    </Modal>
  );
  const send = (action: Action) => {
    setOpen(undefined);
    act.mutate(action);
  };

  return (
    <Card className="flex min-w-0 flex-col gap-4 text-sm text-fg">
      <section className="flex min-w-0 flex-col gap-4" aria-label={`Host ${hostId}`}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 className="min-w-0 break-all font-mono text-sm font-bold text-fg-strong">{hostId}</h2>
          {facts ? (
            <StatusLight tone={HOST_STATE[facts.state].tone}>
              {HOST_STATE[facts.state].label}
            </StatusLight>
          ) : neverConnected ? (
            <StatusLight tone="neutral">Never connected</StatusLight>
          ) : null}
        </div>

        {act.isPending ? <p role="status">Waiting for the answer of NanoCore…</p> : null}
        {act.isSuccess ? (
          <InlineAlert variant="positive" message={act.data} />
        ) : act.isError ? (
          <Failure action={act.variables} error={act.error} isBusy={isBusy} onSend={send} />
        ) : null}

        {read.isPending ? <Skeleton lines={3} /> : null}
        {neverConnected ? (
          <p>
            This Host has a Token and never connected, so NanoCore has no record of it and nothing
            is on it. Start openkit-nanohost.service on its machine. NanoCore cannot say here
            whether the server configuration names this Host.
          </p>
        ) : read.isError ? (
          <InlineAlert
            message={
              isRefusal(read.error) ? read.error.message : "Couldn't read the state of this Host."
            }
            onRetry={() => void read.refetch()}
          />
        ) : null}
        {facts ? <Facts facts={facts} onRead={() => void read.refetch()} isBusy={isBusy} /> : null}

        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="font-bold text-fg-strong">Tokens</h3>
          {tokens.map((token) => {
            const { tokenId } = token;
            const predecessor = tokens.find((other) => other.tokenId === token.predecessorTokenId);
            const isActive = token.status === 'active' && !isPast(token.expiresAt);
            const isRotationOpen =
              isActive &&
              predecessor?.status === 'rotated' &&
              predecessor.rotationOverlapExpiresAt !== null &&
              !isPast(predecessor.rotationOverlapExpiresAt);
            return (
              <ListRow key={tokenId} className="flex-wrap">
                <div className="min-w-0 flex-1 basis-full sm:basis-0">
                  <p className="break-all font-mono text-xs text-fg-strong">{tokenId}</p>
                  <p className="text-xs text-fg-muted">
                    {tokenState(token)} · issued {localTime(token.issuedAt)} ·{' '}
                    {token.lastUsedAt ? `last used ${localTime(token.lastUsedAt)}` : 'never used'}
                  </p>
                </div>
                {canChange && isRotationOpen
                  ? dialog(
                      `abort:${tokenId}`,
                      'Keep the old Token',
                      <Dialog title="Keep the old Token?">
                        <p>
                          The new Token ends now and NanoCore clears its credential file. The old
                          Token stays until it expires, unless somebody ended it.
                        </p>
                        <Confirm
                          label="End the new Token"
                          variant="negative"
                          isDisabled={isBusy}
                          onPress={() => send({ kind: 'abort', tokenId })}
                        />
                      </Dialog>
                    )
                  : null}
                {canChange && isActive && !isRotationOpen
                  ? dialog(
                      `rotate:${tokenId}`,
                      'Replace Token',
                      <Dialog title="Replace this Token?">
                        <p>
                          NanoCore writes a new Token into the other credential file. The old Token
                          works for 24 more hours, so the Host can change over without an
                          interruption.
                        </p>
                        <p>
                          The new Token expires when the old one does, at{' '}
                          {localTime(token.expiresAt)}. Issue a new Token when the Host needs more
                          time.
                        </p>
                        <Confirm
                          label="Replace Token"
                          isDisabled={isBusy}
                          onPress={() => send({ kind: 'rotate', tokenId })}
                        />
                      </Dialog>
                    )
                  : null}
              </ListRow>
            );
          })}
          {canIssue ? (
            <div>
              {dialog(
                'issue',
                'Issue a new Token',
                <TokenDialog
                  title="Issue a new Token?"
                  confirm="Issue Token"
                  isBusy={isBusy}
                  onConfirm={(choice) => send({ kind: 'issue', ...choice })}
                >
                  <p>
                    NanoCore writes the Token into a credential file of the Host and never shows it.
                    A Token that the file has now is overwritten there, but it stays valid until it
                    expires: end it in Credentials when nobody needs it.
                  </p>
                  {neverConnected ? (
                    <p>
                      NanoCore checks that the server configuration names this Host before writing
                      the Token.
                    </p>
                  ) : null}
                </TokenDialog>
              )}
            </div>
          ) : null}
        </div>

        {facts && !isEnded ? (
          <div className="flex min-w-0 flex-col gap-4">
            {facts.isConfigured ? (
              <EndChoice
                title="Sign this Host out"
                text="For a machine that must not work for OpenKit now and may do so later. Its Tokens end at once. The machine keeps running, everything on it stays, and NanoCore keeps its places."
              >
                {dialog(
                  'decommission',
                  'Sign out',
                  <Dialog title="Sign this Host out?">
                    <p>
                      All Tokens of this Host end now, its connection closes, and NanoCore clears
                      both credential files. Runs on this Host are interrupted.
                    </p>
                    <p>{AFTER_DECOMMISSION}</p>
                    <Confirm
                      label="Sign the Host out"
                      variant="negative"
                      isDisabled={isBusy}
                      onPress={() => send({ kind: 'decommission' })}
                    />
                  </Dialog>
                )}
              </EndChoice>
            ) : null}
            <EndChoice
              title="End this Host for good"
              text="Only for a machine that can never run again, for example because its disk is dead. NanoCore gives up everything that is on it. Nobody can take this back."
            >
              {facts.refusal ? <p>Not possible now: {facts.refusal.message}</p> : null}
              {dialog(
                'fence',
                'End for good',
                <EndForGood
                  key={facts.expectedRevision}
                  facts={facts}
                  isBusy={isBusy}
                  onSend={send}
                />,
                facts.refusal !== null
              )}
            </EndChoice>
          </div>
        ) : null}
      </section>
    </Card>
  );
}

const NEXT_CONNECTION =
  'The Host reads the credential files when it connects the next time. If it does not come online, start openkit-nanohost.service on its machine.';
const AFTER_DECOMMISSION =
  'To use the machine again, enroll the Host again below and start openkit-nanohost.service there. If the machine never comes back, end the Host for good after it was silent for ten minutes.';
const AFTER_FENCE =
  'For the next Host, change nanohost.identityId in the server configuration, restart NanoCore and enroll the new Host below. If the lost machine could still run, replace the secrets that its Workers received.';

const isPast = (at: string) => Date.parse(at) <= Date.now();

/** The state of a Token in words, with the time that decides it. */
function tokenState({ status, expiresAt, revokedAt, rotationOverlapExpiresAt }: Token): string {
  if (status === 'revoked') return revokedAt ? `Ended ${localTime(revokedAt)}` : 'Ended';
  if (status === 'expired' || isPast(expiresAt)) return `Expired ${localTime(expiresAt)}`;
  if (status === 'rotated')
    return rotationOverlapExpiresAt && !isPast(rotationOverlapExpiresAt)
      ? `Replaced, works until ${localTime(rotationOverlapExpiresAt)}`
      : 'Replaced';
  return `Active until ${localTime(expiresAt)}`;
}

function EndChoice({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 border-t border-border pt-4">
      <h3 className="font-bold text-fg-strong">{title}</h3>
      <p>{text}</p>
      {children}
    </div>
  );
}

function Confirm({
  label,
  variant = 'accent',
  isDisabled,
  onPress,
}: {
  label: string;
  variant?: 'accent' | 'negative';
  isDisabled: boolean;
  onPress: () => void;
}) {
  return (
    <DialogFooter>
      <Button slot="close" variant="secondary">
        Cancel
      </Button>
      <Button variant={variant} isDisabled={isDisabled} onPress={onPress}>
        {label}
      </Button>
    </DialogFooter>
  );
}

/** Asks for the credential file and the lifetime of a Token. */
function TokenDialog({
  title,
  confirm,
  isBusy,
  onConfirm,
  children,
}: {
  title: string;
  confirm: string;
  isBusy: boolean;
  onConfirm: (choice: TokenChoice) => void;
  children: ReactNode;
}) {
  const [targetSlot, setSlot] = useState<Slot>('A');
  const [days, setDays] = useState('90');
  return (
    <Dialog title={title}>
      {children}
      <RadioGroup
        label="Credential file"
        items={[
          { id: 'A', label: 'Slot A' },
          { id: 'B', label: 'Slot B' },
        ]}
        value={targetSlot}
        onChange={(value) => setSlot(value === 'B' ? 'B' : 'A')}
      />
      <Picker
        label="Valid for"
        items={LIFETIMES}
        value={days}
        onChange={(value) => setDays(String(value ?? '90'))}
      />
      <Confirm
        label={confirm}
        isDisabled={isBusy}
        onPress={() =>
          onConfirm({
            targetSlot,
            expiresAt: new Date(Date.now() + Number(days) * DAY_MS).toISOString(),
          })
        }
      />
    </Dialog>
  );
}

/** The decision belongs to the facts that it shows. New facts make a new dialog, without the word given before. */
function EndForGood({
  facts,
  isBusy,
  onSend,
}: {
  facts: HostFacts;
  isBusy: boolean;
  onSend: (action: Action) => void;
}) {
  const [cannotRunAgain, setCannotRunAgain] = useState(false);
  return (
    <Dialog title="End this Host for good?">
      <p className="break-all font-mono">{facts.hostId}</p>
      {facts.notice ? <InlineAlert variant="notice" message={facts.notice} /> : null}
      <p>
        This ends and is lost. Messages, Artifacts and the files that OpenKit has already stay.
        Nobody can take this back.
      </p>
      <EndsList ends={facts.ends} />
      <Switch isSelected={cannotRunAgain} onChange={setCannotRunAgain}>
        This machine can never run again
      </Switch>
      <Confirm
        label="End the Host for good"
        variant="negative"
        isDisabled={isBusy || !cannotRunAgain}
        onPress={() =>
          onSend({
            kind: 'fence',
            expectedRevision: facts.expectedRevision,
            requestId: createRequestId(),
          })
        }
      />
    </Dialog>
  );
}

function Facts({
  facts,
  isBusy,
  onRead,
}: {
  facts: HostFacts;
  isBusy: boolean;
  onRead: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <p>
        {facts.lastContactAt
          ? `NanoCore heard from it last at ${localTime(facts.lastContactAt)}.`
          : 'NanoCore does not know when it heard from it last.'}{' '}
        {facts.isConfigured
          ? 'The server configuration names this Host.'
          : 'The server configuration does not name this Host.'}
      </p>
      {facts.state === 'fenced' ? (
        <p>{AFTER_FENCE}</p>
      ) : (
        <>
          {facts.notice ? <InlineAlert variant="notice" message={facts.notice} /> : null}
          <details className="w-full min-w-0">
            <summary className="cursor-pointer">What is on this Host</summary>
            <EndsList ends={facts.ends} />
          </details>
          <Button size="sm" variant="secondary" isDisabled={isBusy} onPress={onRead}>
            Read again
          </Button>
        </>
      )}
    </div>
  );
}

/** What is on a Host and ends with it, as NanoCore names it. It names some of a long list and counts all. */
function EndsList({ ends }: { ends: Ends }) {
  const { turns, sandboxes, threadStorages, storagesInRemoval, transportTokens } = ends;
  return (
    <ul className="flex min-w-0 flex-col gap-3" aria-label="What ends with this Host">
      <Kind
        title={countOf(turns.count, 'run that has not ended', 'runs that have not ended')}
        list={turns}
        row={(turn) => <Run key={turn.turnId} turn={turn} />}
      />
      <Kind
        title={countOf(sandboxes.count, 'Sandbox', 'Sandboxes')}
        list={sandboxes}
        row={({ sandboxId, filesNotCollected }) => (
          <li key={sandboxId}>
            <span className="break-all font-mono text-xs">{sandboxId}</span>
            {filesNotCollected.length > 0 ? (
              <>
                <p>
                  Files that OpenKit does not have, from{' '}
                  {countOf(filesNotCollected.length, 'run', 'runs')}:
                </p>
                <ul className="pl-4">
                  {filesNotCollected.map((turn) => (
                    <Run key={turn.turnId} turn={turn} />
                  ))}
                </ul>
              </>
            ) : (
              <p>No files of its runs are missing in OpenKit.</p>
            )}
          </li>
        )}
      />
      <Kind
        title={countOf(
          threadStorages.count,
          'directory of Threads, which cannot continue their conversation without it',
          'directories of Threads, which cannot continue their conversation without them'
        )}
        list={threadStorages}
        row={({ storageRef, workspaceId, threadIds, workersWithUncollectedFiles: missing }) => (
          <li key={storageRef}>
            <span className="break-all font-mono text-xs">{storageRef}</span>
            <p className="flex flex-wrap gap-x-2">
              {threadIds.map((threadId) => (
                <ThreadLink key={threadId} workspaceId={workspaceId} threadId={threadId} />
              ))}
            </p>
            <p>
              {missing === null
                ? 'NanoCore cannot read this Workspace, so nobody knows whether files of earlier runs are only here.'
                : missing === 0
                  ? 'No files of earlier runs are only here.'
                  : `Files of ${countOf(missing, 'earlier run is', 'earlier runs are')} only here.`}
            </p>
          </li>
        )}
      />
      <Kind
        title={countOf(
          storagesInRemoval.count,
          'directory whose removal is not proved, so its data can stay on the disk of the machine',
          'directories whose removal is not proved, so their data can stay on the disk of the machine'
        )}
        list={storagesInRemoval}
        row={({ storageRef }) => (
          <li key={storageRef} className="break-all font-mono text-xs">
            {storageRef}
          </li>
        )}
      />
      {[turns, sandboxes, threadStorages, storagesInRemoval].every(({ count }) => count === 0) ? (
        <li>NanoCore has no record of runs, Sandboxes or directories on it.</li>
      ) : null}
      <li className="font-bold">
        {countOf(transportTokens, 'Token that is not ended', 'Tokens that are not ended')}
      </li>
    </ul>
  );
}

function Kind<Entry>({
  title,
  list: { count, items },
  row,
}: {
  title: string;
  list: { count: number; items: readonly Entry[] };
  row: (entry: Entry) => ReactNode;
}) {
  if (count === 0) return null;
  return (
    <li className="min-w-0">
      <p className="font-bold">{title}</p>
      <ul className="flex min-w-0 flex-col gap-1 pl-4">
        {items.map(row)}
        {count > items.length ? <li>and {count - items.length} more</li> : null}
      </ul>
    </li>
  );
}

function Run({ turn: { workspaceId, threadId, turnId } }: { turn: TurnOnHost }) {
  return (
    <li>
      <span className="break-all font-mono text-xs">{turnId}</span> in{' '}
      <ThreadLink workspaceId={workspaceId} threadId={threadId} />
    </li>
  );
}

function ThreadLink({ workspaceId, threadId }: { workspaceId: string; threadId: string }) {
  return (
    <Link
      to={`/w/${encodeURIComponent(workspaceId)}/t/${encodeURIComponent(threadId)}`}
      className="break-all font-mono text-xs text-accent-content underline"
    >
      {threadId}
    </Link>
  );
}

/** Says what is known after a failure, and what the person can do. */
function Failure({
  action,
  error,
  isBusy,
  onSend,
}: {
  action: Action;
  error: unknown;
  isBusy: boolean;
  onSend: (action: Action) => void;
}) {
  if (action.kind === 'fence') {
    if (error instanceof ApiCallError && error.code === 'revision_conflict')
      return (
        <InlineAlert
          variant="notice"
          message="Nothing was ended. What this Host has, or its last contact, changed after you read it. Read the facts below and decide again."
        />
      );
    if (isRefusal(error)) return <InlineAlert message={error.message} />;
    return (
      <InlineAlert
        message={
          error instanceof ApiCallError && error.code === 'nanohost_credentials_not_cleared'
            ? error.message
            : 'Nobody can say yet whether this Host was ended. Send the same decision again to find out. It is not carried out twice.'
        }
        action={
          <Button size="sm" variant="secondary" isDisabled={isBusy} onPress={() => onSend(action)}>
            Send the same decision again
          </Button>
        }
      />
    );
  }
  if (action.kind === 'decommission') {
    if (isRefusal(error)) return <InlineAlert message={error.message} />;
    return (
      <InlineAlert
        message="Nobody can say yet whether NanoCore finished signing this Host out. Send sign-out again to finish ending its Tokens and clearing both credential files. It does not write a second sign-out."
        action={
          <Button size="sm" variant="secondary" isDisabled={isBusy} onPress={() => onSend(action)}>
            Send sign-out again
          </Button>
        }
      />
    );
  }
  if (error instanceof ApiCallError && error.code === 'nanohost_host_mismatch')
    return <InlineAlert message={error.message} />;
  const next =
    'Look at the Tokens below before you try again. A Token that nobody uses can be ended in Credentials.';
  return (
    <InlineAlert
      message={
        isRefusal(error)
          ? `${error.message} ${next}`
          : `Nobody can say yet whether NanoCore did this. ${next}`
      }
    />
  );
}
