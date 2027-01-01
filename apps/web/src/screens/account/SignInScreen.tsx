import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { CopyText } from '../../app/CopyText';
import { defineForm, readProjection } from '../../app/change-form';
import { useBrowserOnline, useConnection, useCoreClient } from '../../app/core-client';
import { useSentChanges } from '../../app/sent-change';
import type { Surface } from '../../app/surfaces';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  Icon,
  InlineAlert,
  Modal,
  Page,
  PageHeader,
  Skeleton,
  TextField,
} from '../../primitives';
import { useWorkspaceStore } from '../workspace-store';
import { AccountScope, useAccountChanging, useAccountVisit } from './AccountScope';
import { CHANGE_LIMIT_MS, notSentMessage } from './account-visit';
import {
  type ChangePasswordIdentityState,
  ChangePasswordSection,
  useChangePasswordController,
} from './ChangePasswordSection';
import { useMyWorkspaceInvitations } from './data';
import { InvitationsPanel } from './InvitationsPanel';
import { MembersScreen } from './MembersScreen';
import { RegistrationPage } from './RegistrationForm';
import {
  type AccountMutationRequest,
  accountAdmissionKey,
  accountOriginFailure,
  BOOTSTRAP_ADMIN_TOKEN_DURATION_LABEL,
  BootstrapSessionPresentError,
  changeProfile,
  consumeBootstrapOwner,
  credentialsKey,
  isServerBootstrapRequired,
  isUnauthenticated,
  useAccountAdmission,
  useAccountCredentials,
  useAccountIdentity,
  useAccountMutation,
  useRegistrationOpen,
} from './session';

/** Full-viewport account-state frame shown before the product shell is admitted. */
export function AccountFrame({ children }: { children: ReactNode }) {
  return (
    <main
      aria-label="Account access"
      className="flex min-h-dvh items-center justify-center bg-canvas px-6 py-8 text-fg"
    >
      <div className="min-w-0 w-full max-w-sm">{children}</div>
    </main>
  );
}

/** Stable account-admission progress shown only before any admission result exists. */
function AccountChecking() {
  const visit = useAccountVisit();
  const changing = useAccountChanging();
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    if (!changing || retry) return;
    const timer = setTimeout(() => setRetry(true), CHANGE_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [changing, retry]);
  if (changing && retry)
    return (
      <AccountReadFailure
        retry={() => {
          visit.retryAccountCheck();
          setRetry(false);
        }}
      />
    );
  return (
    <AccountFrame>
      <div className="text-center" role="status" aria-live="polite">
        <p className="text-sm font-bold text-fg-strong">
          {changing ? 'Signing in…' : 'Checking account access…'}
        </p>
      </div>
    </AccountFrame>
  );
}

/** Retryable protected-read failure that never guesses an authentication state. */
function AccountReadFailure({
  retry,
  message = "Couldn't check account access.",
}: {
  retry: () => void;
  message?: string | undefined;
}) {
  return (
    <AccountFrame>
      <InlineAlert message={message} onRetry={retry} />
    </AccountFrame>
  );
}

const NAME_LENGTH_SENTENCE =
  'Display name must contain at least one character and at most 256 Unicode code points.';

/** Route setup immediately so its visit can accept the link while admission is pending. */
export function AccountBoundary(props: Parameters<typeof Admission>[0]) {
  return (
    <AccountScope>
      <Admission {...props} />
    </AccountScope>
  );
}

function Admission({
  children,
  registration = false,
  inlineSetup = false,
  readFailureMessage,
}: {
  children: ReactNode;
  registration?: boolean;
  inlineSetup?: boolean;
  readFailureMessage?: string | undefined;
}) {
  const queryClient = useQueryClient();
  const [setup, setSetup] = useState(false);
  const [createdEmail, setCreatedEmail] = useState('');
  const admission = useAccountAdmission({ registration });
  if (registration || (inlineSetup && setup && isUnauthenticated(admission.error)))
    return (
      <AccountFrame>
        <RegistrationPage
          admission={admission}
          inline={inlineSetup}
          onExit={(email = '') => {
            setSetup(false);
            setCreatedEmail(email);
          }}
        />
      </AccountFrame>
    );
  if (admission.isPending) return <AccountChecking />;
  if (
    admission.isSuccess ||
    (admission.data && admission.error instanceof TypeError && !readFailureMessage)
  )
    return children;
  if (isUnauthenticated(admission.error))
    return (
      <SignInScreen
        createdEmail={createdEmail}
        onSetup={inlineSetup ? () => setSetup(true) : undefined}
      />
    );
  return (
    <AccountReadFailure
      message={readFailureMessage}
      retry={() => {
        void queryClient.resetQueries({ queryKey: accountAdmissionKey, exact: true });
      }}
    />
  );
}

type EntryMode = 'signIn' | 'signUp' | 'owner';

/** Closing registration unmounts the entire public sign-up draft, including its password. */
export function SignInScreen({
  createdEmail = '',
  onSetup,
}: {
  createdEmail?: string;
  onSetup?: (() => void) | undefined;
} = {}) {
  const policy = useRegistrationOpen();
  const online = useBrowserOnline();
  const [mode, setMode] = useState<EntryMode>('signIn');
  const signupOpen = online && policy.isSuccess && policy.data.open;
  if (mode === 'signUp' && !signupOpen) {
    return (
      <AccountFrame>
        <Card className="flex flex-col gap-4">
          <h1 className="text-title font-heading text-fg-strong">Set up your account</h1>
          <p role="status">Registration is by invitation.</p>
          <Button onPress={() => setMode('signIn')}>Sign in</Button>
        </Card>
      </AccountFrame>
    );
  }
  return (
    <AccountEntry
      createdEmail={createdEmail}
      onSetup={onSetup}
      mode={mode}
      setMode={setMode}
      signupOpen={signupOpen}
      registrationClosed={!signupOpen && !policy.isPending}
      refresh={() => void policy.refetch()}
    />
  );
}

function AccountEntry({
  createdEmail,
  onSetup,
  mode,
  setMode,
  signupOpen,
  registrationClosed,
  refresh,
}: {
  createdEmail: string;
  onSetup: (() => void) | undefined;
  mode: EntryMode;
  setMode: (mode: EntryMode) => void;
  signupOpen: boolean;
  registrationClosed: boolean;
  refresh: () => void;
}) {
  const client = useCoreClient();
  const inRouter = useInRouterContext();
  const signingUp = mode !== 'signIn';
  const bootstrapRequired = mode === 'owner';
  const [name, setName] = useState('');
  const [email, setEmail] = useState(createdEmail);
  const [password, setPassword] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [adminToken, setAdminToken] = useState('');
  const [consumePending, setConsumePending] = useState(false);
  const [consumeClosed, setConsumeClosed] = useState(false);
  const [consumeFailure, setConsumeFailure] = useState<string | null>(null);
  const mutation = useAccountMutation();
  const showingToken = adminToken.length > 0;
  const failure =
    mutation.error?.message === 'The account operation failed. Try again.'
      ? mutation.variables?.operation === 'signUp'
        ? "Couldn't sign up. Try again."
        : "Couldn't sign in. Try again."
      : mutation.error?.message;
  const formBusy = mutation.isPending || consumePending;

  /** Clear the password on submit, before a successful sign-in can unmount the form. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (showingToken || formBusy) return;
    if (bootstrapRequired) {
      if (consumeClosed) return;
      void consumeOwner();
      return;
    }
    const request: AccountMutationRequest = {
      operation: signingUp ? 'signUp' : 'signIn',
      email,
      name,
      password,
    };
    setPassword('');
    mutation.mutate(request, {
      onError: (error, variables) => {
        if (variables.operation !== 'signUp') return;
        if (isServerBootstrapRequired(error)) setMode('owner');
        else refresh();
      },
    });
  }

  /** Sends the bootstrap secret once. A non-201 closes that secret for this screen. */
  async function consumeOwner() {
    if (consumeClosed || showingToken || consumePending) return;
    const input = { displayName: name, email, password, token: bootstrapToken };
    setBootstrapToken('');
    setPassword('');
    setConsumePending(true);
    setConsumeFailure(null);
    try {
      const issued = await consumeBootstrapOwner(client, input);
      mutation.reset();
      setAdminToken(issued);
    } catch (error) {
      const local = notSentMessage(error);
      setConsumeClosed(!local);
      setConsumeFailure(
        local ??
          (error instanceof BootstrapSessionPresentError
            ? 'A session is already present on this browser. Sign out, then return to finish bootstrap. The bootstrap token will not be sent again.'
            : 'This attempt did not finish. The bootstrap token will not be sent again. If the owner was created, sign in. A lost administrator token is recovered on a stopped server and does not reopen bootstrap.')
      );
    } finally {
      input.token = '';
      input.password = '';
      input.email = '';
      input.displayName = '';
      setConsumePending(false);
    }
  }

  /** Signs in only after the administrator token is already on screen. */
  function signInWithOwner() {
    setPassword('');
    mutation.mutate({ operation: 'signIn', email, name: '', password });
  }

  /** Drops the one-time administrator token when the disclosure closes. */
  function closeAdminToken() {
    setAdminToken('');
    setPassword('');
    setMode('signIn');
    mutation.reset();
  }

  return (
    <AccountFrame>
      <Card className="flex flex-col gap-5">
        <header>
          <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">OpenKit</p>
          <h1 className="mt-1 text-title font-heading text-fg-strong">Account access</h1>
          <p className="mt-1 text-sm text-fg-muted">
            {bootstrapRequired
              ? 'Create the first owner of this server.'
              : signingUp
                ? 'Set up your account.'
                : createdEmail
                  ? 'Your account was created. Sign in to continue.'
                  : 'Sign in to continue.'}
          </p>
        </header>
        {showingToken ? (
          <section aria-label="One-time administrator token" className="flex flex-col gap-3">
            <div>
              <h2 className="text-sm font-bold text-fg-strong">Copy this token now</h2>
              <p className="mt-1 text-sm text-fg-muted">
                Copy this administrator token before signing in. It is shown once and is not stored
                in this browser. It lasts {BOOTSTRAP_ADMIN_TOKEN_DURATION_LABEL}.
              </p>
            </div>
            <TextField
              label="Administrator token"
              type="text"
              value={adminToken}
              isReadOnly
              autoComplete="off"
            />
            <div className="flex justify-end">
              <CopyText value={adminToken} revealed />
            </div>
            <TextField
              label="Password"
              type="password"
              value={password}
              onChange={setPassword}
              isDisabled={mutation.isPending}
              isRequired
              autoComplete="current-password"
            />
            {mutation.isPending ? (
              <p role="status" aria-live="polite" className="text-sm text-fg-muted">
                Signing in…
              </p>
            ) : null}
            {mutation.isError ? <InlineAlert message={failure ?? mutation.error.message} /> : null}
            <div className="flex items-center justify-between gap-3 pt-1">
              <ActionButton isQuiet isDisabled={mutation.isPending} onPress={closeAdminToken}>
                Close
              </ActionButton>
              <Button
                isDisabled={mutation.isPending || password.length === 0}
                onPress={signInWithOwner}
              >
                Sign in
              </Button>
            </div>
          </section>
        ) : (
          <form aria-label="Account access" className="flex flex-col gap-3" onSubmit={submit}>
            {signingUp ? (
              <TextField
                label="Display name"
                description="This is what other people see. You sign in with your email."
                value={name}
                onChange={setName}
                isDisabled={formBusy}
                isRequired
              />
            ) : null}
            <TextField
              label="Email"
              type="email"
              value={email}
              onChange={setEmail}
              isDisabled={formBusy}
              isRequired
            />
            <TextField
              label="Password"
              type="password"
              value={password}
              onChange={setPassword}
              isDisabled={formBusy}
              isRequired
            />
            {bootstrapRequired ? (
              <>
                <p className="text-sm text-fg-muted">
                  This server still needs its one-time bootstrap token.
                </p>
                <TextField
                  label="Bootstrap token"
                  type="password"
                  value={bootstrapToken}
                  onChange={setBootstrapToken}
                  isDisabled={formBusy || consumeClosed}
                  isRequired
                  autoComplete="off"
                  description={`The administrator token lasts ${BOOTSTRAP_ADMIN_TOKEN_DURATION_LABEL}.`}
                />
              </>
            ) : null}
            {consumePending ? (
              <p role="status" aria-live="polite" className="text-sm text-fg-muted">
                Creating the owner…
              </p>
            ) : null}
            {mutation.isPending ? (
              <p role="status" aria-live="polite" className="text-sm text-fg-muted">
                {signingUp ? 'Signing up…' : 'Signing in…'}
              </p>
            ) : null}
            {consumeFailure && <InlineAlert message={consumeFailure} />}
            {mutation.isError &&
            !isServerBootstrapRequired(mutation.error) &&
            consumeFailure === null ? (
              <InlineAlert message={failure ?? mutation.error.message} />
            ) : null}
            {!bootstrapRequired ? (
              <div className="flex flex-col gap-1 text-sm text-fg-muted">
                <p>
                  Setting up a new server?{' '}
                  <ActionButton
                    type="button"
                    isQuiet
                    isDisabled={formBusy}
                    onPress={() => {
                      setMode('owner');
                      setPassword('');
                      mutation.reset();
                    }}
                  >
                    Use bootstrap token
                  </ActionButton>
                </p>
                {registrationClosed ? <p>Registration is by invitation.</p> : null}
                <p>
                  Have an invitation code from an administrator?{' '}
                  {onSetup ? (
                    <ActionButton isQuiet isDisabled={formBusy} onPress={onSetup}>
                      Set up your account
                    </ActionButton>
                  ) : inRouter ? (
                    <Link
                      to="/?register=1"
                      className="font-medium text-accent underline underline-offset-2 hover:text-accent-hover"
                    >
                      Set up your account
                    </Link>
                  ) : (
                    <a
                      href="/?register=1"
                      className="font-medium text-accent underline underline-offset-2 hover:text-accent-hover"
                    >
                      Set up your account
                    </a>
                  )}
                </p>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-3 pt-1">
              {signupOpen || signingUp ? (
                <ActionButton
                  type="button"
                  isQuiet
                  isDisabled={formBusy}
                  onPress={() => {
                    setMode(signingUp ? 'signIn' : 'signUp');
                    setPassword('');
                    setBootstrapToken('');
                    mutation.reset();
                  }}
                >
                  {signingUp ? 'Sign in' : 'Sign up'}
                </ActionButton>
              ) : (
                <span />
              )}
              <Button type="submit" isDisabled={formBusy || (signingUp && consumeClosed)}>
                {signingUp ? (bootstrapRequired ? 'Create owner' : 'Sign up') : 'Sign in'}
              </Button>
            </div>
          </form>
        )}
      </Card>
    </AccountFrame>
  );
}

interface AccountScreenProps {
  initialSection: Surface['accountSection'];
  accessTokens: ReactNode;
  adminAccess: ReactNode;
  vault: ReactNode;
  vaultAdmin: ReactNode;
}

function AccountSection({
  title,
  summary,
  open,
  toggle,
  children,
}: {
  title: string;
  summary?: string;
  open: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ActionButton
        isQuiet
        aria-expanded={open}
        onPress={toggle}
        size="lg"
        className="w-full min-w-0 justify-start"
      >
        <Icon name={open ? 'chevron-down' : 'chevron-right'} />
        <span className="font-bold">{title}</span>{' '}
        {summary ? (
          <span className="ml-auto min-w-0 truncate text-xs text-fg-muted">{summary}</span>
        ) : null}
      </ActionButton>
      {open ? children : null}
    </div>
  );
}

function displayNameFailure(error: unknown): string {
  const reason = notSentMessage(error) ?? accountOriginFailure(error);
  if (reason) return reason;
  if (error instanceof ApiCallError && error.status === 429) {
    return 'Too many attempts. Wait a little, then try again.';
  }
  if (error instanceof ApiCallError && error.status === 401) {
    return 'Your sign-in ended. Sign in again.';
  }
  if (error instanceof ApiCallError && error.status === 400) return NAME_LENGTH_SENTENCE;
  return 'Couldn’t confirm the display name. Try again.';
}

function DisplayNameEditor({
  current,
  onSaved,
}: {
  current: string;
  onSaved: () => Promise<unknown>;
}) {
  const client = useCoreClient();
  const [name, setName] = useState(current);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setName(current), [current]);

  async function save() {
    const next = name.trim();
    if (!next || [...next].length > 256) return;
    setPending(true);
    setFailure(null);
    try {
      await changeProfile(client, { method: 'updateDisplayName', input: { name: next } });
      await onSaved();
    } catch (error) {
      setFailure(displayNameFailure(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <TextField
        label="Display name"
        description="This is what other people see. You sign in with your email."
        value={name}
        onChange={setName}
        isDisabled={pending}
        isRequired
        autoComplete="name"
      />
      {failure ? <InlineAlert message={failure} /> : null}
      <Button
        isDisabled={pending || name.trim().length === 0 || [...name.trim()].length > 256}
        onPress={() => void save()}
      >
        Save
      </Button>
    </Card>
  );
}

export function AccountScreen({
  initialSection,
  accessTokens,
  adminAccess,
  vault,
  vaultAdmin,
}: AccountScreenProps) {
  const mutation = useAccountMutation();
  const identity = useAccountIdentity();
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : null;
  const { current: credentials, inventory } = useAccountCredentials(true);
  const admission = useAccountAdmission({ enabled: false });
  const workspaceId = useWorkspaceStore((state) => state.currentWorkspaceId);
  const workspace = admission.data?.items.find(
    (item) => item.workspace.id === workspaceId
  )?.workspace;
  const { invitations } = useMyWorkspaceInvitations();
  const pending =
    invitations.isSuccess && !invitations.isFetching
      ? invitations.data.items.filter((item) => item.effectiveStatus === 'pending').length
      : undefined;
  const current = credentials?.items.some(
    (item) => item.kind === 'auth-session' && item.current && item.status === 'active'
  );
  const owned = caller
    ? credentials?.items.filter(
        (item) =>
          item.kind === 'access-token' &&
          item.record.ownerUserId === caller.userId &&
          item.record.status === 'active'
      )
    : undefined;
  const canSelectAdmin =
    caller?.kind === 'session' &&
    owned?.some((item) => item.kind === 'access-token' && item.record.scope === 'server-admin');
  const [displayNameSaved, setDisplayNameSaved] = useState(false);
  const [section, setSection] = useState<string | null>(
    initialSection === 'my-admin-access' ? 'access-tokens' : (initialSection ?? 'workspace')
  );
  const [showAdmin, setShowAdmin] = useState(initialSection === 'my-admin-access');
  const passwordIdentity: ChangePasswordIdentityState =
    caller?.kind === 'session'
      ? { status: 'verified-session', userId: caller.userId }
      : caller !== null || isUnauthenticated(identity.error) || isUnauthenticated(admission.error)
        ? { status: 'departed' }
        : { status: 'unverified' };
  const passwordChange = useChangePasswordController(passwordIdentity);
  function disclosure(id: string) {
    return { open: section === id, toggle: () => setSection(section === id ? null : id) };
  }

  return (
    <Page>
      <PageHeader eyebrow="Settings" title="Account" subtitle="My credentials and access" />
      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          {identity.isPending ? (
            <Skeleton lines={1} />
          ) : (
            <p className="text-sm font-bold text-fg-strong [overflow-wrap:anywhere]">
              {caller?.name ?? 'Account'}
            </p>
          )}
          <p className="mt-1 text-xs text-fg-muted">Sign out on this browser.</p>
        </div>
        <Button
          variant="secondary"
          isDisabled={mutation.isPending}
          onPress={() => {
            mutation.mutate(
              {
                operation: 'signOut',
                email: '',
                name: '',
                password: '',
              },
              {
                onSuccess: () => passwordChange.reset(),
              }
            );
          }}
        >
          {mutation.waitingToSignOut ? 'Waiting to sign out…' : 'Sign out'}
        </Button>
      </Card>
      {caller?.kind === 'session' ? (
        <>
          <DisplayNameEditor
            current={caller.name ?? ''}
            onSaved={async () => {
              await identity.refetch();
              setDisplayNameSaved(true);
            }}
          />
          {displayNameSaved ? <p role="status">Display name saved.</p> : null}
        </>
      ) : null}
      {mutation.isPending && !mutation.waitingToSignOut ? (
        <p role="status" aria-live="polite" className="text-sm text-fg-muted">
          Signing out…
        </p>
      ) : null}
      {mutation.isError ? <InlineAlert message={mutation.error.message} /> : null}
      {identity.isError ? (
        <InlineAlert
          message="Couldn't verify your account name."
          onRetry={() => void identity.refetch()}
        />
      ) : null}
      <div className="flex min-w-0 flex-col gap-2">
        <AccountSection
          title="Sign-ins"
          summary={current ? 'This browser' : undefined}
          {...disclosure('sign-ins')}
        >
          {inventory.isError ? (
            <InlineAlert
              message="Couldn't load your sign-ins."
              onRetry={() => void inventory.refetch()}
            />
          ) : inventory.data ? (
            <SignIns key={caller?.userId} credentials={inventory.data} blocked={!credentials} />
          ) : (
            <Skeleton lines={3} />
          )}
        </AccountSection>
        {caller?.kind === 'session' ? (
          <AccountSection title="Password" {...disclosure('password')}>
            <ChangePasswordSection
              key={caller.userId}
              controller={passwordChange}
              onOpenAccessTokens={() => {
                setShowAdmin(false);
                setSection('access-tokens');
              }}
            />
          </AccountSection>
        ) : null}
        <AccountSection
          title="Access tokens"
          summary={owned ? `${owned.length} active` : undefined}
          {...disclosure('access-tokens')}
        >
          {canSelectAdmin ? (
            <AccountSection
              title="My admin access"
              open={showAdmin}
              toggle={() => setShowAdmin(!showAdmin)}
            >
              {adminAccess}
            </AccountSection>
          ) : null}
          {showAdmin && canSelectAdmin ? null : accessTokens}
        </AccountSection>
        <AccountSection
          title="Workspace access"
          summary={
            pending
              ? `${pending} pending ${pending === 1 ? 'invitation' : 'invitations'}`
              : undefined
          }
          {...disclosure('workspace')}
        >
          <InvitationsPanel />
          <MembersScreen />
        </AccountSection>
        <AccountSection title="Vault" summary={workspace?.name} {...disclosure('vault')}>
          {credentials?.canManageServerCredentials ? (
            <Button variant="secondary" onPress={() => setSection('vault-admin')}>
              Manage credentials and grants
            </Button>
          ) : null}
          {vault}
        </AccountSection>
      </div>
      {credentials?.canManageServerCredentials ? (
        <div className="border-t border-separator pt-3">
          <h2 className="text-lg font-heading text-fg-strong">Server administration</h2>
          <AccountSection title="Vault administration" {...disclosure('vault-admin')}>
            {vaultAdmin}
          </AccountSection>
        </div>
      ) : null}
    </Page>
  );
}

function signInTime(at: string) {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
}

const endSession = defineForm<{ id: string; label: string }, Record<never, never>, null>()({
  id: 'credential.revoke',
  operation: 'credential.revoke',
  labels: {},
  identity: (t) => ['auth-session', t.id],
  things: (t) => [['credential.revoke', 'auth-session', t.id]],
  reference: (t) => t.id,
  home: () => 'browser-sign-ins',
  words: (t) => `the sign-in from ${t.label} ended`,
  refusal: "Couldn't end that sign-in.",
  input: ({ id }) => ({ kind: 'auth-session', id }),
  refresh: (cache) => readProjection(cache, credentialsKey),
});

/** Only a different active session may be ended here. This browser uses Sign out. */
function SignIns({
  credentials,
  blocked,
}: {
  blocked: boolean;
  credentials: NonNullable<ReturnType<typeof useAccountCredentials>['current']>;
}) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const connection = useConnection();
  const changes = useSentChanges(client);
  const [receipt, setReceipt] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const notices = changes.read().filter((c) => c.home === 'browser-sign-ins');
  const sessions = credentials.items.filter((item) => item.kind === 'auth-session');
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-lg font-heading text-fg-strong">Browser sign-ins</h2>
      {receipt ? <p role="status">{receipt}</p> : null}
      {notices.map((state) => {
        const session = sessions.find((item) => item.id === state.reference);
        return state.phase === 'sending' ? (
          <p key={state.key} role="status">
            Ending sign-in…
          </p>
        ) : (
          <ChangeStatus
            key={state.key}
            changes={changes}
            state={state}
            refresh={() =>
              cache.invalidateQueries(
                { queryKey: credentialsKey, exact: true },
                { throwOnError: true }
              )
            }
            current={
              state.looked && !blocked
                ? session?.status === 'active'
                  ? 'This sign-in is active now.'
                  : 'This sign-in is no longer active.'
                : undefined
            }
          />
        );
      })}
      {sessions.length === 0 ? <p>No browser sign-ins to manage.</p> : null}
      {sessions.map((session) => {
        const label = signInTime(session.issuedAt);
        const end = changes.forms.bind(
          endSession,
          { id: session.id, label },
          { revision: null, values: {} },
          cache
        );
        const ambiguous = sessions.some(
          (other) =>
            other.id !== session.id &&
            !other.current &&
            other.status === 'active' &&
            signInTime(other.issuedAt) === label
        );
        return (
          <div
            key={session.id}
            className="flex flex-col items-start gap-2 border-t border-separator pt-3 [overflow-wrap:anywhere]"
          >
            <p className="font-bold">
              {session.current ? 'This browser' : `Signed in on ${label}`}
            </p>
            {session.current ? (
              <p>Signed in on {label}. Use Sign out above to end this sign-in.</p>
            ) : null}
            <p>
              {session.status === 'active' ? 'Active · Expires ' : 'Expired '}
              {signInTime(session.expiresAt)}
            </p>
            {!session.current && session.status === 'active' ? (
              ambiguous ? (
                <p>These sign-ins have the same start time. You cannot reliably tell them apart.</p>
              ) : (
                <Modal
                  trigger={
                    <Button
                      variant="secondary"
                      isDisabled={
                        blocked ||
                        connection.failed ||
                        !end.send ||
                        notices.some((heldChange) => heldChange.phase === 'sending')
                      }
                    >
                      End sign-in
                    </Button>
                  }
                >
                  <Dialog title="End sign-in?">
                    <p>
                      The browser signed in on {label} will lose access. This browser will stay
                      signed in.
                    </p>
                    <DialogFooter>
                      <Button variant="secondary" slot="close">
                        Cancel
                      </Button>
                      <Button
                        variant="negative"
                        slot="close"
                        isDisabled={
                          blocked ||
                          connection.failed ||
                          !end.send ||
                          notices.some((heldChange) => heldChange.phase === 'sending')
                        }
                        onPress={() => {
                          setReceipt('');
                          const controller = new AbortController();
                          active.current = controller;
                          void end.send?.(undefined, {
                            signal: controller.signal,
                            confirmed: (out) =>
                              setReceipt(
                                out.status === 'ending' ? 'Sign-in is ending.' : 'Sign-in ended.'
                              ),
                          });
                        }}
                      >
                        Confirm end sign-in
                      </Button>
                    </DialogFooter>
                  </Dialog>
                </Modal>
              )
            ) : null}
          </div>
        );
      })}
    </Card>
  );
}
