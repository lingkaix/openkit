import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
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
import {
  type ChangePasswordIdentityState,
  ChangePasswordSection,
  useChangePasswordController,
} from './ChangePasswordSection';
import { useMyWorkspaceInvitations } from './data';
import { InvitationsPanel } from './InvitationsPanel';
import { MembersScreen } from './MembersScreen';
import { RegistrationForm } from './RegistrationForm';
import {
  type AccountMutationRequest,
  accountAdmissionKey,
  BOOTSTRAP_ADMIN_TOKEN_DURATION_LABEL,
  BootstrapSessionPresentError,
  consumeBootstrapOwner,
  credentialsKey,
  isServerBootstrapRequired,
  isUnauthenticated,
  useAccountAdmission,
  useAccountCredentials,
  useAccountIdentity,
  useAccountMutation,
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
  return (
    <AccountFrame>
      <div className="text-center" role="status" aria-live="polite">
        <p className="text-sm font-bold text-fg-strong">Checking account access…</p>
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

/**
 * Global protected-read boundary for every route.
 *
 * @param children Product routes rendered only after the protected read succeeds.
 */
export function AccountBoundary({
  children,
  registration = false,
  readFailureMessage,
}: {
  children: ReactNode;
  registration?: boolean;
  readFailureMessage?: string | undefined;
}) {
  const queryClient = useQueryClient();
  const admission = useAccountAdmission();

  if (admission.isPending) return <AccountChecking />;
  if (admission.isError && isUnauthenticated(admission.error)) {
    return registration ? (
      <AccountFrame>
        <RegistrationForm />
      </AccountFrame>
    ) : (
      <SignInScreen />
    );
  }
  if (admission.isError) {
    return (
      <AccountReadFailure
        message={readFailureMessage}
        retry={() => {
          void queryClient.resetQueries({ queryKey: accountAdmissionKey, exact: true });
        }}
      />
    );
  }
  return children;
}

/** Email/password account gate backed only by existing Core Client auth operations. */
export function SignInScreen() {
  const client = useCoreClient();
  const inRouter = useInRouterContext();
  const [mode, setMode] = useState<'signIn' | 'signUp'>('signIn');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [bootstrapRequired, setBootstrapRequired] = useState(false);
  const [adminToken, setAdminToken] = useState('');
  const [consumePending, setConsumePending] = useState(false);
  const [consumeClosed, setConsumeClosed] = useState(false);
  const [consumeFailure, setConsumeFailure] = useState<'recovery' | 'session' | null>(null);
  const mutation = useAccountMutation();
  const signingUp = mode === 'signUp';
  const showingToken = adminToken.length > 0;
  const failure =
    mutation.error?.message === 'The account operation failed. Try again.'
      ? mutation.variables?.operation === 'signUp'
        ? "Couldn't sign up. Try again."
        : "Couldn't sign in. Try again."
      : mutation.error?.message;
  const formBusy = mutation.isPending || consumePending;

  /** Submits live form values as one immediate request and clears password after failure. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (showingToken) return;
    if (signingUp && bootstrapRequired) {
      if (consumeClosed) return;
      void consumeOwner();
      return;
    }
    const request: AccountMutationRequest = {
      operation: mode,
      email,
      name,
      password,
    };
    mutation.mutate(request, {
      onSettled: () => setPassword(''),
      onError: (error, variables) => {
        if (variables.operation === 'signUp' && isServerBootstrapRequired(error)) {
          setBootstrapRequired(true);
        }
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
      setConsumeClosed(true);
      setConsumeFailure(error instanceof BootstrapSessionPresentError ? 'session' : 'recovery');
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
    setBootstrapRequired(false);
    setMode('signIn');
    mutation.reset();
  }

  return (
    <AccountFrame>
      <Card className="flex flex-col gap-5">
        <header>
          <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">OpenKit</p>
          <h1 className="mt-1 text-title font-heading text-fg-strong">Account access</h1>
          <p className="mt-1 text-sm text-fg-muted">Sign in or create an account to continue.</p>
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
              <Button
                variant="secondary"
                onPress={() => {
                  void navigator.clipboard?.writeText(adminToken).catch(() => undefined);
                }}
              >
                Copy
              </Button>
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
                label="Name"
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
            {signingUp && bootstrapRequired ? (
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
            {consumeFailure === 'session' ? (
              <InlineAlert message="A session is already present on this browser. Sign out, then return to finish bootstrap. The bootstrap token will not be sent again." />
            ) : null}
            {consumeFailure === 'recovery' ? (
              <InlineAlert message="This attempt did not finish. The bootstrap token will not be sent again. If the owner was created, sign in. A lost administrator token is recovered on a stopped server and does not reopen bootstrap." />
            ) : null}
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
                      setMode('signUp');
                      setBootstrapRequired(true);
                      setPassword('');
                      mutation.reset();
                    }}
                  >
                    Use bootstrap token
                  </ActionButton>
                </p>
                <p>
                  Have a setup code from an administrator?{' '}
                  {inRouter ? (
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
              <ActionButton
                type="button"
                isQuiet
                isDisabled={formBusy}
                onPress={() => {
                  setMode(signingUp ? 'signIn' : 'signUp');
                  setPassword('');
                  setBootstrapToken('');
                  setBootstrapRequired(false);
                  mutation.reset();
                }}
              >
                {signingUp ? 'Sign in' : 'Sign up'}
              </ActionButton>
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
          Sign out
        </Button>
      </Card>
      {mutation.isPending ? (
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
  const sessions = credentials.items.filter((item) => item.kind === 'auth-session');
  const end = useMutation({
    retry: false,
    mutationFn: (id: string) =>
      client.operations['credential.revoke']({ kind: 'auth-session', id }),
    onSettled: () => cache.invalidateQueries({ queryKey: credentialsKey, exact: true }),
  });
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-lg font-heading text-fg-strong">Browser sign-ins</h2>
      {end.isPending ? <p role="status">Ending sign-in…</p> : null}
      {end.isError ? (
        <InlineAlert message="We couldn't confirm the change. Check your sign-ins before trying again." />
      ) : null}
      {end.isSuccess ? (
        <p role="status">
          {end.data.status === 'ending' ? 'Sign-in is ending.' : 'Sign-in ended.'}
        </p>
      ) : null}
      {sessions.length === 0 ? <p>No browser sign-ins to manage.</p> : null}
      {sessions.map((session) => {
        const label = signInTime(session.issuedAt);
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
                      isDisabled={blocked || connection.failed || end.isPending}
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
                        isDisabled={blocked || connection.failed || end.isPending}
                        onPress={() => end.mutate(session.id)}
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
