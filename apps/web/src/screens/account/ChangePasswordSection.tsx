import { AuthChangePasswordRequestSchema } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, TextField } from '../../primitives';
import { notSentMessage } from './account-visit';
import { accountGeneration } from './generation';
import { changeProfile, credentialsKey } from './session';

type ChangePasswordOutcome =
  | { readonly kind: 'changed' }
  | { readonly kind: 'failed'; readonly message: string };

interface AccountChangePasswordState {
  readonly userId: string;
  readonly generation: number;
  readonly pending: boolean;
  readonly outcome: ChangePasswordOutcome | null;
}

export type ChangePasswordIdentityState =
  | { readonly status: 'verified-session'; readonly userId: string }
  | { readonly status: 'departed' }
  | { readonly status: 'unverified' };

export interface ChangePasswordController {
  readonly pending: boolean;
  readonly outcome: ChangePasswordOutcome | null;
  readonly submit: (input: {
    currentPassword: string;
    newPassword: string;
    revokeOtherSessions: true;
  }) => Promise<void>;
  readonly clearOutcome: () => void;
  readonly reset: () => void;
}

function changePasswordFailureMessage(error: unknown): string {
  const local = notSentMessage(error);
  if (local) return local;
  if (error instanceof ApiCallError) {
    if (error.code === 'INVALID_PASSWORD') {
      return 'Your current password is incorrect. Your password was not changed.';
    }
    if (error.code === 'PASSWORD_TOO_SHORT' || error.code === 'PASSWORD_TOO_LONG') {
      return 'Check the password length. Use 8 to 128 characters.';
    }
    if (error.code === 'CREDENTIAL_ACCOUNT_NOT_FOUND') {
      return 'This account does not have a password to change.';
    }
    if (error.status === 401) {
      return 'Your sign-in ended. Sign in again to change your password.';
    }
    if (error.status === 429) {
      return 'Too many attempts. Wait a moment before trying again.';
    }
  }
  return "Couldn't confirm the password change. Try again. If it fails again, sign in with the new password.";
}

/**
 * Holds only pending state and the plain outcome of a password change for the verified signed-in
 * person across section collapse/reopen, transient identity refreshes/errors, and failed sign-out
 * attempts. Password text is never stored here; only actual departure (confirmed unauthenticated
 * or successful sign-out) or another verified person clears it.
 */
export function useChangePasswordController(
  identityState: ChangePasswordIdentityState
): ChangePasswordController {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const [state, setState] = useState<AccountChangePasswordState | null>(null);
  const mountedRef = useRef(true);
  const currentGeneration = accountGeneration();
  const verifiedUserId = identityState.status === 'verified-session' ? identityState.userId : null;
  const activeUserRef = useRef<string | null>(verifiedUserId);
  const pendingRef = useRef(false);
  const seqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (identityState.status === 'verified-session') {
    activeUserRef.current = identityState.userId;
  } else if (identityState.status === 'departed') {
    activeUserRef.current = null;
  }

  useEffect(() => {
    if (identityState.status === 'verified-session' && verifiedUserId !== null) {
      setState((current) => {
        if (
          !current ||
          (current.userId === verifiedUserId && current.generation === currentGeneration)
        ) {
          return current;
        }
        seqRef.current += 1;
        pendingRef.current = false;
        return null;
      });
    } else if (identityState.status === 'departed') {
      seqRef.current += 1;
      pendingRef.current = false;
      setState(null);
    } else {
      setState((current) => {
        if (!current || current.generation === currentGeneration) return current;
        seqRef.current += 1;
        pendingRef.current = false;
        activeUserRef.current = null;
        return null;
      });
    }
  }, [identityState.status, verifiedUserId, currentGeneration]);

  const reset = useCallback(() => {
    seqRef.current += 1;
    activeUserRef.current = null;
    pendingRef.current = false;
    setState(null);
  }, []);

  const clearOutcome = useCallback(() => {
    setState((current) =>
      current && !current.pending && current.outcome !== null
        ? { ...current, outcome: null }
        : current
    );
  }, []);

  const submit = useCallback(
    async (input: { currentPassword: string; newPassword: string; revokeOtherSessions: true }) => {
      const requestUserId = activeUserRef.current;
      if (!requestUserId || pendingRef.current) {
        input.currentPassword = '';
        input.newPassword = '';
        return;
      }
      const requestGeneration = accountGeneration();
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      pendingRef.current = true;
      setState({
        userId: requestUserId,
        generation: requestGeneration,
        pending: true,
        outcome: null,
      });
      let succeeded = false;
      try {
        await changeProfile(client, { method: 'changePassword', input: input });
        succeeded = true;
        if (seqRef.current === seq) {
          pendingRef.current = false;
        }
        if (
          mountedRef.current &&
          seqRef.current === seq &&
          activeUserRef.current === requestUserId &&
          accountGeneration() === requestGeneration
        ) {
          setState({
            userId: requestUserId,
            generation: requestGeneration,
            pending: false,
            outcome: { kind: 'changed' },
          });
        }
      } catch (error) {
        if (seqRef.current === seq) {
          pendingRef.current = false;
        }
        if (
          mountedRef.current &&
          seqRef.current === seq &&
          activeUserRef.current === requestUserId &&
          accountGeneration() === requestGeneration
        ) {
          setState({
            userId: requestUserId,
            generation: requestGeneration,
            pending: false,
            outcome: { kind: 'failed', message: changePasswordFailureMessage(error) },
          });
        }
      } finally {
        input.currentPassword = '';
        input.newPassword = '';
        if (seqRef.current === seq) {
          pendingRef.current = false;
        }
      }
      if (
        succeeded &&
        seqRef.current === seq &&
        activeUserRef.current === requestUserId &&
        accountGeneration() === requestGeneration
      ) {
        void queryClient
          .invalidateQueries({ queryKey: credentialsKey, exact: true })
          .catch(() => undefined);
      }
    },
    [client, queryClient]
  );

  const visible =
    state &&
    verifiedUserId !== null &&
    state.userId === verifiedUserId &&
    state.generation === currentGeneration
      ? state
      : null;

  return {
    pending: visible?.pending ?? false,
    outcome: visible?.outcome ?? null,
    submit,
    clearOutcome,
    reset,
  };
}

/**
 * Signed-in password change form on the Account page.
 *
 * Uses the same new-password length rules as registration, always revokes all other browser
 * sign-ins while keeping this browser signed in, and clearly discloses that Access tokens and
 * MCP clients remain active until revoked separately.
 */
export function ChangePasswordSection({
  controller,
  onOpenAccessTokens,
}: {
  controller: ChangePasswordController;
  onOpenAccessTokens: () => void;
}) {
  const connection = useConnection();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const { pending, outcome } = controller;
  const changed = outcome?.kind === 'changed';
  const failure = outcome?.kind === 'failed' ? outcome.message : null;

  const newPasswordValid = AuthChangePasswordRequestSchema.shape.newPassword.safeParse(newPassword);
  const invalidNewPassword = newPassword.length > 0 && !newPasswordValid.success;
  const mismatch = confirmPassword.length > 0 && confirmPassword !== newPassword;
  const validation = AuthChangePasswordRequestSchema.safeParse({
    currentPassword,
    newPassword,
    revokeOtherSessions: true,
  });
  const ready =
    !pending &&
    !connection.failed &&
    validation.success &&
    confirmPassword.length > 0 &&
    confirmPassword === newPassword;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready) return;
    const input = { ...validation.data, revokeOtherSessions: true as const };
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    await controller.submit(input);
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-heading text-fg-strong">Change password</h2>
        <p className="text-sm text-fg-muted">
          Changing your password ends all other browser sign-ins for your account. This browser
          stays signed in.
        </p>
        <p className="text-sm text-fg-muted">
          Access tokens and MCP clients stay active. Revoke any you no longer trust in Access
          tokens.
        </p>
        <div className="pt-1">
          <Button variant="secondary" size="sm" onPress={onOpenAccessTokens}>
            Manage access tokens
          </Button>
        </div>
      </div>

      <form aria-label="Change password" className="flex flex-col gap-3" onSubmit={submit}>
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          isRequired
          value={currentPassword}
          onChange={(value) => {
            setCurrentPassword(value);
            if (changed) controller.clearOutcome();
          }}
          isDisabled={pending || connection.failed}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          isRequired
          isInvalid={invalidNewPassword}
          description={
            invalidNewPassword
              ? 'Check the password length. Use 8 to 128 characters.'
              : 'Use 8 to 128 characters.'
          }
          value={newPassword}
          onChange={(value) => {
            setNewPassword(value);
            if (changed) controller.clearOutcome();
          }}
          isDisabled={pending || connection.failed}
        />
        <TextField
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          isRequired
          isInvalid={mismatch}
          description={mismatch ? 'New passwords do not match.' : undefined}
          value={confirmPassword}
          onChange={(value) => {
            setConfirmPassword(value);
            if (changed) controller.clearOutcome();
          }}
          isDisabled={pending || connection.failed}
        />
        {failure ? <InlineAlert message={failure} /> : null}
        {pending ? (
          <p role="status" aria-live="polite" className="text-sm text-fg-muted">
            Changing password…
          </p>
        ) : null}
        {changed ? (
          <p role="status" aria-live="polite" className="text-sm text-fg-strong">
            Password changed. All other browser sign-ins have ended. This browser stays signed in.
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" isDisabled={!ready}>
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}
