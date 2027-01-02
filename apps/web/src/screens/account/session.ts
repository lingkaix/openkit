import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { type QueryClient, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useCoreClient, useWorkspaceCheck } from '../../app/core-client';
import { retainShellCacheOnLogout } from '../../pwa/shell-cache';
import {
  accountAdmissionKey,
  isUnauthenticated,
  useAccountChanging,
  useAccountVisit,
} from './AccountScope';

import { notSentMessage } from './account-visit';

export { accountAdmissionKey, isUnauthenticated } from './AccountScope';

/** No answer must lead to recovery even when the connection stays open. */
export async function waitForSetupAnswer<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('No answer in time.')), 30_000);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only a current affirmative policy read opens public sign-up. */
export function useRegistrationOpen() {
  const client = useCoreClient();
  const policy = useQuery({
    queryKey: ['auth', 'registration-open'],
    queryFn: () => waitForSetupAnswer(client.auth.email.registrationOpen()),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: 15_000,
  });
  const { refetch } = policy;
  useEffect(() => {
    const refresh = () => void refetch({ cancelRefetch: false });
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refetch]);
  return policy;
}

type AuthorizedWorkspaceList = Awaited<ReturnType<CoreClient['operations']['workspace.list']>>;

/**
 * The latest admission payload discovery may copy once.
 * A later explicit discovery read must call workspace.list again.
 */
const reusableAdmission = new WeakMap<QueryClient, AuthorizedWorkspaceList>();

/** Remembers one successful admission payload for a single discovery reuse. */
function offerReusableAdmission(queryClient: QueryClient, result: AuthorizedWorkspaceList): void {
  reusableAdmission.set(queryClient, result);
}

/**
 * Returns the current admission payload when discovery can reuse it.
 * An in-flight admission read is joined first. An invalidated, missing, or already-taken
 * payload returns undefined so the caller performs its own read.
 */
export async function reuseAdmissionList(
  queryClient: QueryClient
): Promise<AuthorizedWorkspaceList | undefined> {
  const admission = queryClient.getQueryCache().find<AuthorizedWorkspaceList>({
    queryKey: accountAdmissionKey,
    exact: true,
  });
  // A disabled observer can still have a result read in flight. Join that exact fetch.
  const joined = admission?.state.fetchStatus === 'fetching' ? await admission.promise : undefined;
  const offered = joined ?? reusableAdmission.get(queryClient);
  const settled = queryClient.getQueryState(accountAdmissionKey);
  if (!offered || !settled) return undefined;
  if (settled.status !== 'success' || settled.fetchStatus !== 'idle' || settled.isInvalidated) {
    return undefined;
  }
  if (settled.data !== offered) return undefined;
  reusableAdmission.delete(queryClient);
  return offered;
}

/** Invitation list for this account. */
export const myInvitationsKey = ['account', 'my-workspace-invitations'] as const;

/** One administrator-token lifetime. The form offers this duration and no alternative. */
export const BOOTSTRAP_ADMIN_TOKEN_DURATION_MS = 90 * 24 * 60 * 60 * 1000;

/** Visible label for the single administrator-token duration. */
export const BOOTSTRAP_ADMIN_TOKEN_DURATION_LABEL = '90 days';

/** Today's sign-up refusal while the server still has no consumed bootstrap token. */
export const SERVER_BOOTSTRAP_INCOMPLETE_MESSAGE = 'Server bootstrap is incomplete.';

/**
 * Sign-up was refused because server bootstrap is still incomplete.
 *
 * The original transport error is not retained. This value carries no credential.
 */
export class ServerBootstrapRequiredError extends Error {
  constructor() {
    super(SERVER_BOOTSTRAP_INCOMPLETE_MESSAGE);
    this.name = 'ServerBootstrapRequiredError';
  }
}

/** Bootstrap was refused before the secret was checked because a session is already present. */
export class BootstrapSessionPresentError extends Error {
  constructor() {
    super('A session is already present.');
    this.name = 'BootstrapSessionPresentError';
  }
}

/** Bootstrap consumption did not return 201. The secret must not be sent again. */
export class BootstrapConsumeFailedError extends Error {
  constructor() {
    super('Bootstrap consumption did not complete.');
    this.name = 'BootstrapConsumeFailedError';
  }
}

/** True when sign-up failed with today's incomplete-bootstrap refusal. */
export function isServerBootstrapRequired(error: unknown): boolean {
  return error instanceof ServerBootstrapRequiredError;
}

/** True when the transport error is today's incomplete-bootstrap refusal. */
function isIncompleteBootstrapRefusal(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    error.status === 403 &&
    error.message === SERVER_BOOTSTRAP_INCOMPLETE_MESSAGE
  );
}

/** Erases every string field on a credential-bearing record. */
function scrubStrings(record: object): void {
  const fields = record as Record<string, string>;
  for (const key of Object.keys(fields)) fields[key] = '';
}

/**
 * Consumes the one-time bootstrap secret and returns the administrator token.
 *
 * The owner id is allocated here. The request, including the secret and password, is scrubbed
 * before this function settles. A presented session and every other non-201 failure throw a
 * secret-free error so the screen can explain the outcome without sending the secret again.
 *
 * @param client Core client that owns `bootstrap.consume`.
 * @param input Bootstrap secret and the owner identity. Mutated empty before settlement.
 * @returns The one-time administrator token from a 201 response.
 */
export async function consumeBootstrapOwner(
  client: CoreClient,
  input: { token: string; displayName: string; email: string; password: string }
): Promise<string> {
  const request = {
    displayName: input.displayName,
    email: input.email,
    ownerUserId: allocateEntityId('usr'),
    password: input.password,
    token: input.token,
    tokenExpiresAt: new Date(Date.now() + BOOTSTRAP_ADMIN_TOKEN_DURATION_MS).toISOString(),
  };
  try {
    const result = await client.operations['bootstrap.consume'](request);
    const issued = result.token;
    try {
      (result as { token: string }).token = '';
    } catch {
      // A frozen payload keeps its copy until this function returns the extracted string.
    }
    return issued;
  } catch (error) {
    if (notSentMessage(error)) throw error;
    if (isUnauthenticated(error)) throw new BootstrapSessionPresentError();
    throw new BootstrapConsumeFailedError();
  } finally {
    scrubStrings(request);
    scrubStrings(input);
  }
}

/** One transient email-auth request, scrubbed in place before its mutation settles. */
export interface AccountMutationRequest {
  operation: 'signIn' | 'signUp' | 'signOut';
  email: string;
  password: string;
  name: string;
}

/**
 * Reads the protected authorized-Workspace collection that owns account admission.
 *
 * TanStack Query clears an error that has no data when the next fetch starts. The retained error keeps that settled failure mounted through a background refetch. A fresh account visit and an explicit retry both start from a new protected read.
 *
 * @param options.enabled When false, observes the existing admission cache without fetching.
 */
export function useAccountAdmission(options?: {
  readonly enabled?: boolean;
  readonly registration?: boolean;
}) {
  const check = useWorkspaceCheck();
  const changing = useAccountChanging();
  const admission = useQuery({
    queryKey: accountAdmissionKey,
    queryFn: async ({ signal, client: queryClient }) => {
      const result = await check(signal);
      // Reading the signal lets an account transition cancel this fetch before a late response commits.
      signal.throwIfAborted();
      if (
        queryClient.getQueryCache().find({ queryKey: accountAdmissionKey, exact: true })?.isActive()
      )
        offerReusableAdmission(queryClient, result);
      return result;
    },
    retry: false,
    structuralSharing: false,
    enabled: !changing && (options?.enabled ?? true),
    refetchOnWindowFocus: options?.registration ? 'always' : true,
  });
  const retainedError = useRef<unknown>(null);
  if (admission.isSuccess) {
    retainedError.current = null;
  } else if (admission.error) {
    retainedError.current = admission.error;
  }
  if (admission.isPending && admission.isFetched && retainedError.current != null) {
    const error = retainedError.current;
    return {
      ...admission,
      error,
      isError: true as const,
      isInitialLoading: false as const,
      isLoading: false as const,
      isPending: false as const,
      isSuccess: false as const,
      status: 'error' as const,
    };
  }
  return admission;
}

/** Project identity only after admission. Never cache the session response or a mismatched name. */
export function useAccountIdentity() {
  const visit = useAccountVisit();
  const client = useCoreClient();
  const admission = useAccountAdmission({ enabled: false });
  return useQuery({
    queryKey: ['account', 'session-user', admission.dataUpdatedAt],
    enabled: admission.isSuccess && !admission.isFetching,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const caller = await visit.caller(client, signal);
        signal.throwIfAborted();
        const kind = caller.credential.kind;
        const userId = caller.userId;
        if (kind === 'local') return { userId, kind, name: 'Local account' };
        if (kind !== 'session') return { userId, kind, name: null };
        const session = await client.auth.email.getSession();
        signal.throwIfAborted();
        if (session?.user.id === userId) {
          const name = session.user.name?.trim();
          return {
            userId,
            kind,
            name: name && !name.includes('@') && name !== userId ? name : null,
          };
        }
      }
      throw new Error("Couldn't verify the signed-in name.");
    },
  });
}

/** Share the existing Credentials inventory. A failed refresh is not current authority. */
export const credentialsKey = ['settings', 'access-tokens'] as const;

export function useAccountCredentials(enabled: boolean) {
  const client = useCoreClient();
  const inventory = useQuery({
    queryKey: credentialsKey,
    queryFn: ({ signal }) => client.operations['credential.list']({}, { signal }),
    enabled,
    retry: false,
  });
  const current =
    enabled && inventory.isSuccess && inventory.fetchStatus === 'idle' ? inventory.data : undefined;
  return { current, inventory };
}

/** A refusal of the browser address says nothing about the invitation or password. */
export function accountOriginFailure(error: unknown) {
  return error instanceof ApiCallError && error.code === 'cors_origin_forbidden'
    ? 'Open OpenKit at its own address, or ask the administrator to check that address.'
    : undefined;
}

type Email = CoreClient['auth']['email'];
type ProfileChange = {
  [K in 'changePassword' | 'updateDisplayName' | 'completeRegistration']: {
    method: K;
    input: Parameters<Email[K]>[0];
  };
}['changePassword' | 'updateDisplayName' | 'completeRegistration'];

/** Profile changes use the current account directly. Keep credentials out of visit drafts. */
export function changeProfile(client: CoreClient, change: ProfileChange) {
  switch (change.method) {
    case 'changePassword':
      return client.auth.email.changePassword(change.input);
    case 'completeRegistration':
      return client.auth.email.completeRegistration(change.input);
    case 'updateDisplayName':
      return client.auth.email.updateDisplayName(change.input);
  }
}

/** The only errors returned to the form are local messages, not server diagnostics. */
function authFailure(operation: AccountMutationRequest['operation'], error: unknown) {
  const reason = notSentMessage(error) ?? accountOriginFailure(error);
  if (reason) return new Error(reason);
  if (error instanceof ApiCallError && error.status === 429) {
    return new Error('Too many attempts. Wait a little, then try again.');
  }
  if (!(error instanceof ApiCallError) || error.status >= 500 || error.status === 408) {
    return new Error(`Couldn't confirm the result. Check your connection and try again.`);
  }
  if (operation === 'signIn' && error instanceof ApiCallError) {
    if (error.message === 'User is disabled.') {
      return new Error('This account is switched off. Ask the person who invited you.');
    }
    if ([400, 401, 403, 422].includes(error.status)) {
      return new Error(
        "We couldn't sign you in. Use the email address your invitation was sent to, and check the password. If you are not sure which address that is, ask the person who invited you."
      );
    }
  }
  return new Error('The account operation failed. Try again.');
}

/** Discard request fields before waiting, then replace account-scoped state before readmission. */
export function useAccountMutation() {
  const visit = useAccountVisit();
  const client = useCoreClient();

  const changing = useAccountChanging();
  const mutation = useMutation({
    networkMode: 'always',
    mutationFn: async (request: AccountMutationRequest) => {
      const { email, name, password } = request;
      request.email = '';
      request.password = '';
      request.name = '';
      try {
        await visit.change(request.operation === 'signOut', async () => {
          if (request.operation === 'signIn')
            return (await client.auth.email.signIn({ email, password }))?.user?.id;
          if (request.operation === 'signUp')
            return (await client.auth.email.signUp({ email, name, password }))?.user?.id;
          await client.auth.email.signOut();
          return null;
        });
      } catch (error) {
        if (request.operation === 'signUp' && isIncompleteBootstrapRefusal(error)) {
          throw new ServerBootstrapRequiredError();
        }
        throw authFailure(request.operation, error);
      }
    },
    onSuccess: (_data, variables) => {
      visit.retire();
      if (variables.operation === 'signOut') void retainShellCacheOnLogout();
    },
  });
  return {
    ...mutation,
    waitingToSignOut:
      changing &&
      mutation.isPending &&
      mutation.variables?.operation === 'signOut' &&
      !visit.sending,
  };
}
