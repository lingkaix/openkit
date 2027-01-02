import type { OperationOutput } from '@openkit/app-api-schemas';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import { operationFailureMessage } from '../../app/operation-failure';
import { Button, Dialog, InlineAlert, Modal, TextField } from '../../primitives';

/** Current facts take precedence. A refusal is history, not proof of a current block. */
function signInAdvice(
  {
    account,
    invitation,
    hasPassword,
    waitSeconds,
    lastRefusal,
  }: OperationOutput<'user.sign-in-read'>,
  byName: boolean
) {
  if (!account) {
    if (byName)
      return 'No single account matches this name. Use the email address to check the account or find an open invitation.';
    if (!invitation) return 'No account was found. Check the name or email address.';
    return Date.parse(invitation.expiresAt) <= Date.now()
      ? 'The invitation expired. Send a new invitation.'
      : 'Registration is not finished. Ask the person to open their invitation.';
  }
  if (account.status === 'disabled')
    return 'This account is disabled. Check with the server owner.';
  if (!hasPassword)
    return 'This account has no password. Ask the server owner for help setting one.';
  if (waitSeconds)
    return `Too many attempts for this account. The person can try again in ${waitSeconds} ${waitSeconds === 1 ? 'second' : 'seconds'}.`;
  if (!lastRefusal) return { history: 'No refusal was recorded since the server started.' };
  const advice = {
    credentials: 'the credentials did not match; check the email address and password.',
    disabled: 'the account was disabled; try again.',
    'too-many-tries': 'too many attempts; try again, but the network address may still be limited.',
    'server-fault': 'a server error occurred; check the server log at that time.',
    other: 'the reason is unknown; try again.',
  }[lastRefusal.reason];
  return {
    history: `Last refusal since the server started (${new Date(lastRefusal.at).toLocaleString()}): ${advice}`,
  };
}

function AccountSearch() {
  const client = useCoreClient();
  const [input, setInput] = useState('');
  const name = input.trim();
  const read = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async () => {
      const selector = name.includes('@') ? { email: name } : { displayName: name };
      const answer = await client.operations['user.sign-in-read']({ selector });
      return signInAdvice(answer, 'displayName' in selector);
    },
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (name && !read.isPending) read.mutate();
      }}
    >
      <TextField
        label="Exact display name or email address"
        value={input}
        isReadOnly={read.isPending}
        onChange={(value) => {
          read.reset();
          setInput(value);
        }}
      />
      {read.isError ? (
        <InlineAlert
          message={operationFailureMessage(
            read.error,
            "Couldn't check this account. Check the email address and your access, then try again.",
            "Couldn't check this account. Check the connection and try again."
          )}
        />
      ) : null}
      {read.data ? (
        <div role="status" className="flex flex-col gap-2">
          {typeof read.data === 'string' ? (
            <p>{read.data}</p>
          ) : (
            <>
              <p>This account can sign in.</p>
              <p>{read.data.history}</p>
            </>
          )}
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" isDisabled={!name || read.isPending}>
          {read.isPending ? 'Checking…' : 'Check'}
        </Button>
      </div>
    </form>
  );
}

/** Keep the search and its answer inside the administrator's open dialog. */
export function SignInCheck() {
  return (
    <Modal trigger={<Button variant="secondary">Check sign-in</Button>}>
      <Dialog title="Check sign-in" closeLabel="Close sign-in check">
        <AccountSearch />
      </Dialog>
    </Modal>
  );
}
