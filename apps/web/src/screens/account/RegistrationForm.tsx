import {
  CompleteRegistrationRequestSchema,
  RegistrationCodeSchema,
  type RegistrationLookupResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useBrowserOnline, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, Skeleton, TextField } from '../../primitives';
import { readRetryAfterSeconds } from '../chat/timeline/degraded';
import { notSentMessage } from './account-visit';
import {
  accountAdmissionKey,
  accountOriginFailure,
  changeProfile,
  isUnauthenticated,
  type useAccountAdmission,
  useAccountIdentity,
  useAccountMutation,
  waitForSetupAnswer,
} from './session';

declare global {
  interface Window {
    takeRegistrationFragment?: () => string;
  }
}

const unreachable = 'Can’t reach OpenKit right now. Check your connection and try again.';
const offline = 'You’re offline. Reconnect to continue.';
const invalid =
  'This code is not valid. Ask an administrator for a new invitation. If you have already set up your account, sign in.';
const uncertain =
  "We can't tell whether your account was created. Try to sign in with the email and the password you chose. If that does not work, open the invitation link again.";

type Receipt = { message: string };
type Exit = (email?: string) => void;
type Admission = ReturnType<typeof useAccountAdmission>;
type Lookup = { code: string } & (
  | { status: 'checking' }
  | { status: 'matched'; account: RegistrationLookupResponse }
  | { status: 'invalid' | 'retry'; message: string }
);

/** Consume the pre-paint handoff or a later in-app navigation only on the setup route. */
function useSetupFragment(accept?: (code: string) => void) {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  useLayoutEffect(() => {
    const initial = window.takeRegistrationFragment?.();
    const fragment = hash || initial;
    if (!fragment || !accept) return;
    let code = '';
    try {
      code = decodeURIComponent(fragment.slice(1));
    } catch {
      // A malformed link leaves the field available for manual entry.
    }
    accept(code);
  }, [hash, accept]);
  // The router subscribes during layout. Replace later navigations after it is listening.
  useEffect(() => {
    if (hash) navigate(pathname + search, { replace: true });
  }, [pathname, search, hash, navigate]);
}

function Retry({ retry, message = unreachable }: { retry: () => void; message?: string }) {
  const online = useBrowserOnline();
  return (
    <>
      <InlineAlert message={online ? message : offline} />
      <Button variant="secondary" isDisabled={!online} onPress={retry}>
        Try again
      </Button>
    </>
  );
}

function ExistingAccount({ name, blocked }: { name: string | undefined; blocked: ReactNode }) {
  useSetupFragment();
  const mutation = useAccountMutation();
  const navigate = useNavigate();
  if (blocked) return blocked;
  return (
    <>
      <p className="text-sm break-words">
        You are signed in as <strong>{name}</strong>. To set up another account, sign out and open
        the link again.
      </p>
      {mutation.isError && <InlineAlert message={mutation.error.message} />}
      <div className="flex justify-end gap-3">
        <Button
          variant="secondary"
          isDisabled={mutation.isPending}
          onPress={() =>
            mutation.mutate({ operation: 'signOut', email: '', name: '', password: '' })
          }
        >
          {mutation.waitingToSignOut ? 'Waiting to sign out…' : 'Sign out'}
        </Button>
        <Button isDisabled={mutation.isPending} onPress={() => navigate('/')}>
          Continue
        </Button>
      </div>
    </>
  );
}

/** A new link replaces the receipt. Only its own late answer can change a receipt. */
function SignedOut({ blocked, exit }: { blocked: ReactNode; exit: Exit }) {
  const [receipt, setReceipt] = useState<Receipt>();
  const signIn = useAccountMutation();
  const { hash } = useLocation();
  const active = useRef(true);
  const latest = useRef<Receipt | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (hash) latest.current = undefined;
  }, [hash]);
  if (receipt && hash) setReceipt(undefined);
  if (signIn.isPending) return <p role="status">Signing in…</p>;
  if (receipt)
    return (
      <>
        <InlineAlert message={receipt.message} />
        <Button onPress={() => exit()}>Go to sign in</Button>
      </>
    );
  return (
    <InvitationVisit
      blocked={blocked}
      exit={exit}
      created={async (email, password, previous) => {
        if (!active.current || previous !== latest.current) return;
        if (previous) {
          exit(email);
          return;
        }
        try {
          await signIn.mutateAsync({ operation: 'signIn', email, password, name: '' });
        } catch {
          if (active.current) exit(email);
          return;
        }
        exit();
      }}
      close={(answer, previous) => {
        if (previous !== latest.current) return;
        latest.current = answer;
        setReceipt(answer);
      }}
    />
  );
}

/** Admission and the identity it authorizes share one wait, even when the first read is slow. */
export function RegistrationPage({
  admission,
  inline,
  onExit,
}: {
  admission: Admission;
  inline: boolean;
  onExit: Exit;
}) {
  const navigate = useNavigate();
  function exit(email?: string) {
    onExit(email);
    if (!inline) navigate('/', { replace: true });
  }
  const client = useQueryClient();
  const identity = useAccountIdentity();
  const online = useBrowserOnline();
  const [timedOut, setTimedOut] = useState(false);
  const checking = admission.isPending || (admission.isSuccess && identity.isPending);
  useEffect(() => {
    if (!checking || timedOut) return;
    const timer = setTimeout(() => setTimedOut(true), 15_000);
    return () => clearTimeout(timer);
  }, [checking, timedOut]);

  const denied = admission.isError && !isUnauthenticated(admission.error);
  const failed = denied || (admission.isSuccess && identity.isError);
  let blocked: ReactNode = null;
  if (failed || (checking && (!online || timedOut))) {
    blocked = (
      <Retry
        retry={() => {
          setTimedOut(false);
          void client.resetQueries({ queryKey: accountAdmissionKey, exact: true });
        }}
      />
    );
  } else if (checking) {
    blocked = <Skeleton lines={4} />;
  }
  return (
    <Card className="flex flex-col gap-4">
      <header>
        <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">OpenKit</p>
        <h1 className="mt-1 text-title font-heading text-fg-strong">Set up your account</h1>
      </header>
      {admission.isSuccess ? (
        <ExistingAccount name={identity.data?.name ?? identity.data?.userId} blocked={blocked} />
      ) : (
        <SignedOut blocked={blocked} exit={exit} />
      )}
    </Card>
  );
}

function limited(error: ApiCallError) {
  return error.retryAfter
    ? `Too many attempts. Wait ${readRetryAfterSeconds(error)} seconds before trying again.`
    : 'Too many attempts. Wait before trying again.';
}

function registrationRefusal(error: unknown, invalidMessage = invalid) {
  if (!(error instanceof ApiCallError)) return;
  const local = notSentMessage(error);
  if (local) return { message: local, retry: true };
  const origin = accountOriginFailure(error);
  if (origin) return { message: origin, retry: false };
  if (error.status === 429) return { message: limited(error), retry: true };
  if ([400, 403, 410].includes(error.status)) return { message: invalidMessage, retry: false };
}

function InvitationVisit({
  blocked,
  exit,
  created,
  close,
}: {
  blocked: ReactNode;
  exit: Exit;
  created: (email: string, password: string, previous?: Receipt) => Promise<void>;
  close: (answer: Receipt, previous?: Receipt) => void;
}) {
  const client = useCoreClient();
  const online = useBrowserOnline();
  const [code, setCode] = useState('');
  const [lookup, setLookup] = useState<Lookup>();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [locked, setLocked] = useState(false);
  const [failure, setFailure] = useState('');
  const ready = !blocked;
  const completeCode = RegistrationCodeSchema.safeParse(code).success;
  const current = lookup?.code === code ? lookup : undefined;
  const account = current?.status === 'matched' ? current.account : undefined;

  const editCode = useCallback((next: string) => {
    setCode(next);
    setFailure('');
    setPassword('');
  }, []);
  useSetupFragment(locked ? undefined : editCode);

  const check = useCallback(async () => {
    const request: Lookup = { code, status: 'checking' };
    setLookup(request);
    setFailure('');
    let answer: Lookup;
    try {
      const account = await waitForSetupAnswer(client.auth.email.lookupRegistration({ code }));
      answer = { code, status: 'matched', account };
    } catch (error) {
      const reason = registrationRefusal(error);
      answer = {
        code,
        status: !reason || reason.retry ? 'retry' : 'invalid',
        message: reason?.message ?? unreachable,
      };
    }
    setLookup((previous) => (previous === request ? answer : previous));
  }, [client, code]);

  useEffect(() => {
    if (ready && online && completeCode && !current && !locked) void check();
  }, [ready, online, completeCode, current, locked, check]);

  if (blocked) return blocked;

  const validation = CompleteRegistrationRequestSchema.safeParse({ code, name, password });
  const canFinish = !!account && online && !locked && validation.success;
  const longName = [...name].length > 256;
  const invalidPassword = password.length > 0 && (password.length < 8 || password.length > 128);

  async function finish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canFinish || !validation.success || !account) return;
    setLocked(true);
    setFailure('');
    const pending = { message: uncertain };
    let previous: Receipt | undefined;
    const timer = setTimeout(() => {
      previous = pending;
      validation.data.password = '';
      close(pending);
    }, 30_000);
    try {
      await changeProfile(client, {
        method: 'completeRegistration',
        input: { ...validation.data },
      });
      clearTimeout(timer);
      setPassword('');
      void created(account.email, validation.data.password, previous);
    } catch (error) {
      const reason = registrationRefusal(
        error,
        previous
          ? invalid
          : 'Couldn’t finish setup. Check your invitation code or request a new one.'
      );
      if (!reason) {
        if (!previous) close(pending);
        return;
      }
      if (previous) {
        close({ message: `${reason.message} Open the invitation link again.` }, previous);
        return;
      }
      setLocked(false);
      setPassword('');
      if (!reason.retry) {
        setCode('');
        setLookup(undefined);
      }
      setFailure(reason.message);
    } finally {
      validation.data.password = '';
      clearTimeout(timer);
    }
  }

  return (
    <form aria-label="Set up your account" className="flex flex-col gap-3" onSubmit={finish}>
      <p className="text-sm text-fg-muted">
        This creates your account on this OpenKit server. You join Workspaces afterwards.
      </p>
      <TextField
        label="Invitation code"
        type="password"
        autoComplete="off"
        isReadOnly={locked}
        isRequired
        value={code}
        onChange={editCode}
        description={
          !code
            ? 'Paste the code from your invitation.'
            : !completeCode
              ? 'Check the invitation code. Paste the full code from your link.'
              : undefined
        }
      />
      {!online && <InlineAlert message={offline} />}
      {current?.status === 'checking' && (
        <p className="text-sm text-fg-muted" role="status">
          Checking invitation…
        </p>
      )}
      {current?.status === 'invalid' && <InlineAlert message={current.message} />}
      {current?.status === 'retry' && online && (
        <Retry message={current.message} retry={() => void check()} />
      )}
      {account && (
        <>
          <TextField
            label="Email"
            type="email"
            autoComplete="username"
            className="[&_input]:h-auto [&_input]:border-0 [&_input]:px-0 [&_input]:font-medium [&_input]:text-fg-strong"
            value={account.email}
            isReadOnly
            description={`Invitation expires ${new Date(account.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`}
          />
          <TextField
            label="Display name"
            value={name}
            onChange={setName}
            isReadOnly={locked}
            isRequired
            isInvalid={longName}
            description={
              longName
                ? 'Display name is too long. Use up to 256 characters.'
                : 'This is what other people see. You sign in with your email.'
            }
          />
          <TextField
            label="New password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={setPassword}
            isReadOnly={locked}
            isRequired
            isInvalid={invalidPassword}
            description="Use 8 to 128 characters."
          />
        </>
      )}
      {failure && <InlineAlert message={failure} />}
      {account && !locked && !name.trim() && !longName && (
        <p role="status" className="text-sm text-fg-muted">
          Enter a display name to continue.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <Button variant="secondary" isDisabled={locked} onPress={() => exit()}>
          Sign in
        </Button>
        {account && (
          <Button type="submit" isDisabled={!canFinish}>
            {locked ? 'Setting up account…' : 'Finish setup'}
          </Button>
        )}
      </div>
    </form>
  );
}
