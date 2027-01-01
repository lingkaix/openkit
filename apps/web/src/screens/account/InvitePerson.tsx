import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { Checkbox, CheckboxGroup } from 'react-aria-components';
import { CopyText } from '../../app/CopyText';
import { useConnection, useCoreClient } from '../../app/core-client';
import { operationFailure } from '../../app/operation-failure';
import { Button, Dialog, DialogFooter, InlineAlert, Modal, TextField } from '../../primitives';
import { workspaceAcceptsChanges } from '../chat/data';
import { configKeyId, serverConfigKey } from '../settings/config-draft';
import {
  type AccountWorkspaceInvitation,
  type AccountWorkspaceSummary,
  invitationList,
  memberManagementKeys,
  shareableWorkspace,
} from './data';
import { waitForSetupAnswer } from './session';
import { WorkspaceOfferLabel } from './workspace-offer-label';

type Workspace = Pick<AccountWorkspaceSummary['workspace'], 'id' | 'name'>;
type Source =
  | { workspace: Workspace; disabled: boolean }
  | { workspaces: AccountWorkspaceSummary[]; checkAccess: (() => void) | undefined };
type Batch = {
  expiresAt: string;
  email?: string;
  code?: string;
  links: { workspace: Workspace; path: string }[];
  remaining: Workspace[];
};
type Problem =
  | { kind: 'refused'; message: string }
  | { kind: 'setup-lost'; replacementFailure?: string }
  | { kind: 'unknown'; requestId: string; checked: boolean; reason?: string }
  | { kind: 'record'; invitation: AccountWorkspaceInvitation; requestId: string }
  | { kind: 'withdraw-lost'; requestId: string; message?: string };

function publicOrigin(value: unknown) {
  if (typeof value !== 'string') return;
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return;
  const host = url.hostname.replace(/\.$/, '');
  if (
    /^(?:127\.|0\.0\.0\.0$|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\]$)/.test(host) ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  )
    return;
  return url.origin;
}

function useInvitationAddress(member: boolean, disclosure = false) {
  const client = useCoreClient();
  const key = serverConfigKey('server.runtime');
  const config = useQuery({
    queryKey: ['settings', 'configuration', 'entity', configKeyId(key)],
    queryFn: ({ signal }) =>
      waitForSetupAnswer(client.operations['config.read']({ key }, { signal })),
    enabled: !member,
    refetchOnMount: 'always',
    retry: false,
    gcTime: 0,
  });
  const ready =
    member || (config.isFetchedAfterMount && config.isSuccess && config.fetchStatus === 'idle');
  const server = ready && !member ? config.data?.document?.server : undefined;
  const published =
    server && typeof server === 'object' && 'publicBaseUrl' in server
      ? server.publicBaseUrl
      : undefined;
  const origin = ready ? publicOrigin(published ?? window.location.origin) : undefined;
  const retry = () => void config.refetch();
  const notice = origin ? null : !member && (config.isFetching || config.isPending) ? (
    <p role="status">Checking server address…</p>
  ) : (
    <InlineAlert
      message={
        ready
          ? 'This address only works on this computer. Open OpenKit at its public address to invite someone.'
          : 'Couldn’t check the server address.'
      }
      {...(member
        ? {}
        : disclosure || ready
          ? {
              action: (
                <Button variant="secondary" onPress={retry}>
                  Check again
                </Button>
              ),
            }
          : { onRetry: retry })}
    />
  );
  return { origin, notice, canEdit: !member && !ready && !!config.data };
}

function invitationText(batch: Batch, origin: string) {
  const date = new Date(batch.expiresAt).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const lines = ['Join OpenKit', ''];
  if (batch.code) {
    lines.push(`1. Open ${origin}/?register=1`, '2. Paste this setup code:', batch.code);
    if (batch.links.length)
      lines.push(
        '3. After you set up your account, open each Workspace you want to join and choose Accept:'
      );
  } else lines.push('Open the Workspace link and choose Accept:');
  for (const link of batch.links) lines.push(`${link.workspace.name}:`, origin + link.path);
  lines.push('', `Valid until ${date}. Don't share this text.`);
  return lines.join('\n');
}

function accessNotice(checkAccess: (() => void) | undefined) {
  return checkAccess ? (
    <InlineAlert
      message="Confirm administrator access to continue."
      action={
        <Button variant="secondary" onPress={checkAccess}>
          Check again
        </Button>
      }
    />
  ) : null;
}

// The person can select the text as soon as it appears. Copy must always match it.
function CopyInvitation({
  batch,
  member,
  expired,
  checkAccess,
}: {
  batch: Batch;
  member: boolean;
  expired: () => boolean;
  checkAccess: (() => void) | undefined;
}) {
  const address = useInvitationAddress(member, true);
  const [text, setText] = useState('');
  useLayoutEffect(() => {
    if (!text && !checkAccess && address.origin) setText(invitationText(batch, address.origin));
  }, [address.origin, batch, text, checkAccess]);
  if (!text) return accessNotice(checkAccess) ?? address.notice;
  return (
    <>
      <p>Copy this now. You won’t see it again. Anyone with this text can use it.</p>
      <p className="select-all whitespace-pre-wrap wrap-anywhere rounded-ok bg-layer-2 p-3">
        {text}
      </p>
      <DialogFooter>
        <Button variant="secondary" slot="close">
          Done
        </Button>
        <CopyText
          value={text}
          revealed
          label="Copy invitation"
          variant="accent"
          expired={expired}
        />
      </DialogFooter>
    </>
  );
}

/** Mount the one-time result only inside the dialog. Neither the command nor its answer enters a cache. */
export function InvitePerson(source: Source) {
  const member = 'workspace' in source;
  const title = member ? 'Copy a link' : 'Invite a person';
  return (
    <Modal
      trigger={
        <Button variant="secondary" isDisabled={member ? source.disabled : !!source.checkAccess}>
          {title}
        </Button>
      }
    >
      <Dialog title={title} closeLabel="Close invitation">
        <InvitationForm {...source} />
      </Dialog>
    </Modal>
  );
}

function ReplacementWarning() {
  return (
    <p className="text-sm text-fg-muted">
      An earlier invitation for this address will stop working.
    </p>
  );
}

function refusal(error: unknown, fallback: string) {
  const result = operationFailure(error);
  return result.kind === 'refused' ? (result.reason ?? fallback) : undefined;
}

function InvitationForm(source: Source) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const offline = useConnection().failed;
  const member = 'workspace' in source;
  const checkAccess = member ? undefined : source.checkAccess;
  const { origin, notice, canEdit } = useInvitationAddress(member);
  const [email, setEmail] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [batch, setBatch] = useState<Batch>();
  const [problem, setProblem] = useState<Problem>();
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    active.current = !checkAccess;
    return () => {
      active.current = false;
    };
  }, [checkAccess]);
  useLayoutEffect(() => {
    if (!batch) return;
    const timer = setTimeout(() => setExpired(true), Date.parse(batch.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [batch]);

  const candidates =
    member || batch
      ? []
      : source.workspaces.filter(
          (row) => shareableWorkspace(row) && workspaceAcceptsChanges(row.workspace)
        );
  const checks = useQueries({
    queries: candidates.map((row) => ({
      ...invitationList(client, row.workspace.id),
      refetchOnMount: 'always' as const,
    })),
  });
  const checking = checks.some((check) => check.isFetching || check.isPending);
  const failed = checks.filter(
    (check) => check.isError && !(check.error instanceof ApiCallError && check.error.status === 403)
  );
  const choices = candidates
    .filter(
      (_, index) =>
        checks[index]?.isSuccess && !checks[index]?.isFetching && checks[index]?.isFetchedAfterMount
    )
    .map((row) => row.workspace);
  const blocked = busy || offline || !origin || !!checkAccess || (member && source.disabled);
  const unavailable =
    accessNotice(checkAccess) ??
    notice ??
    (offline ? (
      <p role="status">Reconnect to continue.</p>
    ) : (
      member &&
      source.disabled && <p role="status">Check your access to this Workspace in Members.</p>
    ));
  function refresh(workspaceId: string) {
    void cache.invalidateQueries({ queryKey: memberManagementKeys.invitations(workspaceId) });
  }

  // A background tab can resume before its expiry timer runs.
  function checkExpired(current: Batch) {
    if (Date.now() < Date.parse(current.expiresAt)) return false;
    setExpired(true);
    return true;
  }

  // Only an explicit Finish can repeat a request whose answer was lost.
  async function create(next: Batch, repeat?: string) {
    if (pending.current || blocked || checkExpired(next)) return;
    pending.current = true;
    setBusy(true);
    setBatch(next);
    setProblem(undefined);
    try {
      if (next.email && !next.code) {
        try {
          const { code } = await waitForSetupAnswer(
            client.operations['user.registration-invite']({
              email: next.email,
              expiresAt: next.expiresAt,
            })
          );
          next = { ...next, code };
        } catch (error) {
          const message = refusal(
            error,
            'Check the email address and whether this person already has an account.'
          );
          if (message === undefined) setProblem({ kind: 'setup-lost' });
          else if (problem?.kind === 'setup-lost')
            setProblem({ kind: 'setup-lost', replacementFailure: message });
          else setProblem({ kind: 'refused', message });
          return;
        }
      }
      while (active.current && next.remaining.length && !checkExpired(next)) {
        const workspace = next.remaining[0]!;
        const workspaceId = workspace.id;
        const requestId = repeat ?? createRequestId();
        try {
          const { invitation, inviteLink } = await waitForSetupAnswer(
            client.operations['workspace.invitation-create']({
              workspaceId,
              requestId,
              delivery: 'link',
              expiresAt: next.expiresAt,
            })
          );
          if (!inviteLink || invitation.effectiveStatus !== 'pending') {
            setProblem({ kind: 'record', invitation, requestId });
            return;
          }
          next = {
            ...next,
            remaining: next.remaining.slice(1),
            links: [...next.links, { workspace, path: inviteLink }],
          };
          repeat = undefined;
        } catch (error) {
          const message = refusal(error, 'Check the Workspace and the invitation details.');
          if (repeat || message === undefined) {
            setProblem({
              kind: 'unknown',
              requestId,
              checked: !!repeat,
              ...(message ? { reason: message } : {}),
            });
          } else setProblem({ kind: 'refused', message });
          return;
        } finally {
          refresh(workspaceId);
        }
      }
    } finally {
      pending.current = false;
      setBatch(next);
      setBusy(false);
    }
  }

  async function withdraw(record: Extract<Problem, { kind: 'record' }>) {
    if (pending.current || blocked || record.invitation.effectiveStatus !== 'pending') return;
    const { workspaceId, invitationId, revision } = record.invitation;
    pending.current = true;
    setBusy(true);
    try {
      const { invitation } = await waitForSetupAnswer(
        client.operations['workspace.invitation-revoke']({
          workspaceId,
          invitationId,
          expectedRevision: revision,
        })
      );
      setProblem({ kind: 'record', invitation, requestId: record.requestId });
    } catch (error) {
      const message = refusal(error, 'Check the invitation in Members before withdrawing it.');
      setProblem({
        kind: 'withdraw-lost',
        requestId: record.requestId,
        ...(message ? { message } : {}),
      });
    } finally {
      refresh(workspaceId);
      pending.current = false;
      setBusy(false);
    }
  }

  if (expired || (batch && Date.now() >= Date.parse(batch.expiresAt)))
    return <p role="status">This invitation expired.</p>;
  if (busy)
    return (
      <>
        <p role="status">
          {problem?.kind === 'record' && problem.invitation.effectiveStatus === 'pending'
            ? 'Withdrawing link…'
            : 'Creating invitation…'}
        </p>
        {accessNotice(checkAccess)}
      </>
    );
  if (batch && !problem && batch.remaining.length === 0) {
    return (
      <CopyInvitation
        batch={batch}
        member={member}
        expired={() => checkExpired(batch)}
        checkAccess={checkAccess}
      />
    );
  }
  if (batch) {
    const [current, ...later] = batch.remaining;
    const setup = batch.email && !batch.code;
    const status =
      problem?.kind === 'refused'
        ? 'Not created'
        : problem?.kind === 'record'
          ? 'Created'
          : 'Couldn’t confirm';
    return (
      <>
        <ul className="flex flex-col gap-2 wrap-anywhere">
          {batch.email && <li>Setup code — {setup ? status : 'Created'}</li>}
          {batch.links.map(({ workspace }) => (
            <li key={workspace.id}>{workspace.name} — Created</li>
          ))}
          {current && (
            <li>
              {current.name} — {setup || !problem ? 'Not started' : status}
            </li>
          )}
          {later.map((item) => (
            <li key={item.id}>{item.name} — Not started</li>
          ))}
        </ul>
        {!problem && (
          <Button isDisabled={blocked} onPress={() => void create(batch)}>
            Continue
          </Button>
        )}
        {problem?.kind === 'refused' && (
          <>
            <InlineAlert
              message={!setup && current ? `${current.name}: ${problem.message}` : problem.message}
            />
            {setup ? (
              <Button onPress={() => setBatch(undefined)}>Check email address</Button>
            ) : (
              <>
                <Button isDisabled={blocked} onPress={() => void create(batch)}>
                  Try again
                </Button>
                {!member && (
                  <Button
                    variant="secondary"
                    isDisabled={blocked}
                    onPress={() => void create({ ...batch, remaining: later })}
                  >
                    Leave this Workspace out
                  </Button>
                )}
              </>
            )}
          </>
        )}
        {problem?.kind === 'setup-lost' && (
          <>
            <p>{batch.email}</p>
            <ReplacementWarning />
            {problem.replacementFailure && (
              <InlineAlert
                message={`The replacement was not created. ${problem.replacementFailure} The earlier code may still work.`}
              />
            )}
            <Button isDisabled={blocked} onPress={() => void create(batch)}>
              Replace setup code
            </Button>
          </>
        )}
        {problem?.kind === 'unknown' && (
          <>
            {problem.checked && (
              <InlineAlert
                message={[
                  'We couldn’t check the first request.',
                  problem.reason,
                  'Check the invitation in Members before replacing it.',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
            )}
            <p>This may create the link if it wasn’t saved.</p>
            <Button isDisabled={blocked} onPress={() => void create(batch, problem.requestId)}>
              Finish
            </Button>
          </>
        )}
        {problem?.kind === 'withdraw-lost' && (
          <>
            {problem.message ? (
              <InlineAlert message={problem.message} />
            ) : (
              <p>
                We couldn’t confirm the withdrawal. Check in Members before replacing this link.
              </p>
            )}
            <Button isDisabled={blocked} onPress={() => void create(batch, problem.requestId)}>
              Check link
            </Button>
          </>
        )}
        {problem?.kind === 'record' && (
          <RecordedLink
            record={problem}
            blocked={blocked}
            withdraw={() => void withdraw(problem)}
            replace={() => void create(batch)}
          />
        )}
        {unavailable}
      </>
    );
  }
  if (!origin && !canEdit) return unavailable;
  const chosen = choices.filter((item) => selected.includes(item.id));
  const cannotSubmit = blocked || chosen.length !== selected.length || (!member && !email.trim());
  return (
    <form
      className="flex flex-1 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (cannotSubmit || !origin) return;
        void create({
          expiresAt: new Date(Date.now() + (7 * 24 - 1) * 3_600_000).toISOString(),
          ...(member ? {} : { email: email.trim() }),
          links: [],
          remaining: member ? [source.workspace] : chosen,
        });
      }}
    >
      {member ? (
        <p>
          This link gives one person full membership in {source.workspace.name}, including
          permission to manage members.
        </p>
      ) : (
        <>
          <TextField
            type="email"
            label="Email address"
            isRequired
            autoComplete="off"
            value={email}
            onChange={setEmail}
          />
          <ReplacementWarning />
          <p className="font-bold">Workspaces (optional)</p>
          {checking && <p role="status">Checking Workspaces…</p>}
          {failed.length > 0 && (
            <InlineAlert
              message="Couldn’t check all Workspaces"
              action={
                <Button
                  variant="secondary"
                  onPress={() => failed.forEach((check) => void check.refetch())}
                >
                  Check again
                </Button>
              }
            />
          )}
          {!checking && chosen.length !== selected.length && (
            <InlineAlert
              message="A selected Workspace is no longer available."
              action={
                <Button onPress={() => setSelected(chosen.map((item) => item.id))}>
                  Remove unavailable Workspaces
                </Button>
              }
            />
          )}
          {choices.length > 0 ? (
            <>
              <p>They choose which Workspaces to join.</p>
              <CheckboxGroup
                aria-label="Workspaces (optional)"
                value={selected}
                onChange={setSelected}
                className="flex flex-col gap-2"
              >
                {choices.map((item) => (
                  <Checkbox
                    key={item.id}
                    value={item.id}
                    className="flex cursor-pointer items-center gap-2 rounded-ok border border-border px-3 py-2 data-[selected]:border-accent data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus"
                  >
                    {({ isSelected }) => (
                      <>
                        <span aria-hidden="true">{isSelected ? '✓' : '○'}</span>
                        <WorkspaceOfferLabel name={item.name} id={item.id} />
                      </>
                    )}
                  </Checkbox>
                ))}
              </CheckboxGroup>
            </>
          ) : (
            !checking && <p>You can invite someone without a Workspace.</p>
          )}
        </>
      )}
      {unavailable}
      <DialogFooter>
        <Button variant="secondary" slot="close">
          Cancel
        </Button>
        <Button type="submit" isDisabled={cannotSubmit}>
          {member ? 'Create link' : 'Create invitation'}
        </Button>
      </DialogFooter>
    </form>
  );
}

function RecordedLink({
  record,
  blocked,
  withdraw,
  replace,
}: {
  record: Extract<Problem, { kind: 'record' }>;
  blocked: boolean;
  withdraw: () => void;
  replace: () => void;
}) {
  const status = record.invitation.effectiveStatus;
  if (status === 'accepted') return <p>Someone joined with this link.</p>;
  if (status === 'pending')
    return (
      <>
        <p>The link exists but can’t be shown again.</p>
        <Button variant="negative" isDisabled={blocked} onPress={withdraw}>
          Withdraw link
        </Button>
      </>
    );
  return (
    <>
      <p>
        {status === 'expired'
          ? 'This link expired.'
          : status === 'declined'
            ? 'This link was declined.'
            : 'This link was withdrawn.'}
      </p>
      <Button isDisabled={blocked} onPress={replace}>
        Make a new link
      </Button>
    </>
  );
}
