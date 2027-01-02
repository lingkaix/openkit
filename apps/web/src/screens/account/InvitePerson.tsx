import { ApiCallError } from '@openkit/core-client';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { Checkbox, CheckboxGroup } from 'react-aria-components';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { CopyText } from '../../app/CopyText';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { type ChangeSnapshot, held, useSentChanges } from '../../app/sent-change';
import { Button, Dialog, DialogFooter, InlineAlert, Modal, TextField } from '../../primitives';
import { workspaceAcceptsChanges } from '../chat/data';
import { configKeyId, serverConfigKey } from '../settings/config-draft';
import {
  type AccountWorkspaceSummary,
  invitationList,
  memberManagementKeys,
  revokeInvitation,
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
  | { kind: 'link'; key: string; requestId: string };

const registration = defineForm<string, { workspaces: string[] }, null>()({
  result: 'none',
  risk: 'duplicate' as const,
  id: 'invitation-setup',
  operation: 'user.registration-invite',

  identity: () => [],
  things: () => [['invitation-setup']],
  labels: { workspaces: 'Workspaces' },
  words: 'the setup code was created',
  refusal: 'Check the email address and whether this person already has an account.',
  input: (expiresAt) => ({ expiresAt }),
});
const makeLink = defineForm<
  { workspace: Workspace; expiresAt: string },
  Record<never, never>,
  null
>()({
  result: (t) => memberManagementKeys.invitations(t.workspace.id),
  risk: 'duplicate' as const,
  id: 'invitation-link-create',
  operation: 'workspace.invitation-create',

  identity: (t) => [t.workspace.id],
  things: (t) => [['invitation-link', t.workspace.id]],
  labels: {},
  home: () => 'invitation-links',
  reference: (t) => t.workspace.id,
  verb: (t) => t.workspace.name,
  context: (t) => t.expiresAt,
  words: (t) => 'the link for ' + t.workspace.name + ' was created',
  refusal: 'Check the Workspace and the invitation details.',
  input: ({ workspace, expiresAt }) => ({ workspaceId: workspace.id, delivery: 'link', expiresAt }),
});
const ready = { revision: null, values: {} };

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
  const changes = useSentChanges(useCoreClient());
  const title = member ? 'Copy a link' : 'Invite a person';
  const includesWorkspace = (id: unknown) =>
    member ? source.workspace.id === id : source.workspaces.some((w) => w.workspace.id === id);
  const notices = (
    <EarlierChanges
      changes={changes}
      home={(s) =>
        (!member && s.operation === 'user.registration-invite') ||
        (s.home === 'invitation-links' && includesWorkspace(s.reference)) ||
        (s.operation === 'workspace.invitation-revoke' && includesWorkspace(s.context))
      }
      saved={(s) => {
        if (s.link)
          return `The invitation link for ${s.verb} was created. In Members, withdraw it or use Copy a link to make another.`;
        if (s.operation === 'user.registration-invite')
          return 'The setup code was created. Use Invite a person to make another.';
      }}
    />
  );
  return (
    <>
      <Modal
        trigger={
          <Button variant="secondary" isDisabled={member ? source.disabled : !!source.checkAccess}>
            {title}
          </Button>
        }
      >
        <Dialog title={title} closeLabel="Close invitation">
          {notices}
          <InvitationForm {...source} />
        </Dialog>
      </Modal>
      {notices}
    </>
  );
}

function ReplacementWarning() {
  return (
    <p className="text-sm text-fg-muted">
      An earlier invitation for this address will stop working.
    </p>
  );
}

function InvitationForm(source: Source) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const offline = useConnection().failed;
  const member = 'workspace' in source;
  const checkAccess = member ? undefined : source.checkAccess;
  const { origin, notice, canEdit } = useInvitationAddress(member);
  const [email, setEmail] = useState('');
  const changes = useSentChanges(client);
  const registrationForm = (expiresAt: string) =>
    changes.forms.bind(
      registration,
      expiresAt,
      { revision: null, values: { workspaces: [] } },
      cache
    );
  const draft = registrationForm('');
  const selected = member ? [] : draft.values.workspaces;
  const setSelected = (workspaces: string[]) => draft.edit({ workspaces });
  const lifetime = useRef(new AbortController());
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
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
  // A background tab can resume before its expiry timer runs.
  function checkExpired(current: Batch) {
    if (Date.now() < Date.parse(current.expiresAt)) return false;
    setExpired(true);
    return true;
  }

  // The dialog holds only its live disclosure. Re-entry and repeat get the
  // invitation identity and status, never the code or a reconstructed link.
  async function create(next: Batch) {
    if (pending.current || blocked || checkExpired(next)) return;
    const { signal } = lifetime.current;
    pending.current = true;
    setBusy(true);
    setBatch(next);
    setProblem(undefined);
    try {
      if (next.email && !next.code) {
        const setup = registrationForm(next.expiresAt);
        const answer = await setup.send?.(next.email, {
          signal,
          confirmed(result) {
            next = { ...next, code: result.code };
          },
        });
        if (signal.aborted) return;
        if (!next.code) {
          if (answer?.phase === 'refused') {
            const message = answer.reason ?? registration.refusal!;
            setProblem(
              problem?.kind === 'setup-lost'
                ? { kind: 'setup-lost', replacementFailure: message }
                : { kind: 'refused', message }
            );
          } else setProblem({ kind: 'setup-lost' });
          return;
        }
      }
      while (active.current && !signal.aborted && next.remaining.length && !checkExpired(next)) {
        const workspace = next.remaining[0]!;
        const form = changes.forms.bind(
          makeLink,
          { workspace, expiresAt: next.expiresAt },
          ready,
          cache
        );
        const answer =
          (await form.send?.(undefined, {
            signal,
            confirmed({ invitation, inviteLink }) {
              if (inviteLink && invitation.effectiveStatus === 'pending')
                next = {
                  ...next,
                  remaining: next.remaining.slice(1),
                  links: [...next.links, { workspace, path: inviteLink }],
                };
            },
          })) ?? form.state;
        if (signal.aborted) return;
        if (next.remaining[0] === workspace) {
          if (answer?.phase === 'refused')
            setProblem({ kind: 'refused', message: answer.reason ?? makeLink.refusal! });
          else if (answer) setProblem({ kind: 'link', key: form.key, requestId: answer.requestId });
          return;
        }
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) {
        setBatch(next);
        setBusy(false);
      }
    }
  }

  // Keep a link recovered in this dialog visible once the repeat settles.
  const [reopened] = useState(
    () =>
      new Set(
        changes
          .read()
          .filter(held)
          .map((s) => s.requestId)
      )
  );
  const pendingLinks = changes
    .read()
    .filter(
      (s) =>
        s.home === 'invitation-links' &&
        (held(s) || (s.link && reopened.has(s.requestId))) &&
        (member
          ? s.reference === source.workspace.id
          : source.workspaces.some((w) => w.workspace.id === s.reference))
    );
  const unresolvedSetup = !member && held(draft.state);
  const link = problem?.kind === 'link' ? changes.get(problem.key) : undefined;
  if (expired || (batch && Date.now() >= Date.parse(batch.expiresAt)))
    return (
      <>
        <p role="status">This invitation expired.</p>
        {unresolvedSetup && <ChangeStatus changes={changes} state={draft.state} />}
        {link && held(link) && <ChangeStatus changes={changes} state={link} allowRepeat={false} />}
      </>
    );
  if (busy)
    return (
      <>
        <p role="status">Creating invitation…</p>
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
      problem?.kind === 'refused' ? 'Not created' : link?.link ? 'Created' : 'Couldn’t confirm';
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
            {unresolvedSetup ? (
              <ChangeStatus changes={changes} state={draft.state} />
            ) : (
              <Button isDisabled={blocked} onPress={() => void create(batch)}>
                Replace setup code
              </Button>
            )}
          </>
        )}
        {problem?.kind === 'link' &&
          current &&
          (link?.requestId === problem.requestId ? (
            <LinkOutcome
              state={link}
              blocked={blocked}
              afterLeave={() => setProblem(undefined)}
              replace={() => void create(batch)}
            />
          ) : (
            <Button isDisabled={blocked} onPress={() => void create(batch)}>
              Continue
            </Button>
          ))}
        {unavailable}
      </>
    );
  }
  if (!origin && !canEdit && !unresolvedSetup && !pendingLinks.length) return unavailable;
  const chosen = choices.filter((item) => selected.includes(item.id));
  const cannotSubmit =
    unresolvedSetup ||
    pendingLinks.some((s) => held(s) && (member || selected.includes(s.reference ?? ''))) ||
    blocked ||
    chosen.length !== selected.length ||
    (!member && !email.trim());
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
      {unresolvedSetup && <ChangeStatus changes={changes} state={draft.state} />}
      {pendingLinks.map((s) => (
        <LinkOutcome key={s.id} state={s} blocked={blocked} />
      ))}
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
                isDisabled={unresolvedSetup}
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

function LinkOutcome({
  state,
  blocked,
  afterLeave,
  replace,
}: {
  state: ChangeSnapshot;
  blocked: boolean;
  afterLeave?: () => void;
  replace?: () => void;
}) {
  const client = useCoreClient();
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const id = state.reference!;
  const list = invitationList(client, id);
  const current = useQuery({ ...list, enabled: false });

  const issued = state.link;
  if (!issued)
    return (
      <ChangeStatus
        changes={changes}
        state={state}
        afterLeave={afterLeave}
        allowRepeat={
          !blocked && typeof state.context === 'string' && Date.now() < Date.parse(state.context)
        }
        current={state.looked ? 'Check the invitations in Members.' : undefined}
      />
    );
  const invitation =
    current.data?.items.find(
      (item) => item.invitationId === issued.invitationId && item.revision >= issued.revision
    ) ?? issued;
  const withdraw = changes.forms.bind(
    { ...revokeInvitation, context: (t) => t.workspaceId },
    {
      workspaceId: id,
      invitationId: invitation.invitationId,
      expectedRevision: invitation.revision,
    },
    ready,
    cache
  );
  const status = invitation.effectiveStatus;
  return (
    <>
      <ChangeStatus changes={changes} state={withdraw.state} />
      {status === 'accepted' ? (
        <p>Someone joined with this link.</p>
      ) : status === 'pending' ? (
        <>
          <p>{state.verb}</p>
          <p>The link exists but can’t be shown again.</p>
          {withdraw.state?.phase === 'refused' ? (
            <Button
              isDisabled={blocked || current.isFetching}
              onPress={async () => {
                const result = await current.refetch();
                if (
                  result.isSuccess &&
                  result.data.items.some((item) => item.invitationId === issued.invitationId) &&
                  changes.get(withdraw.key) === withdraw.state
                )
                  withdraw.state && changes.dismiss(withdraw.state);
              }}
            >
              Check link
            </Button>
          ) : (
            !held(withdraw.state) && (
              <Button
                variant="negative"
                isDisabled={blocked || !withdraw.send || current.isFetching}
                onPress={() => void withdraw.send?.()}
              >
                Withdraw link
              </Button>
            )
          )}
        </>
      ) : (
        <>
          <p>
            {status === 'expired'
              ? 'This link expired.'
              : status === 'declined'
                ? 'This link was declined.'
                : 'This link was withdrawn.'}
          </p>
          {replace && (
            <Button isDisabled={blocked || held(withdraw.state)} onPress={replace}>
              Make a new link
            </Button>
          )}
        </>
      )}
    </>
  );
}
