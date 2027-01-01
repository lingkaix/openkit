import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import { Button, InlineAlert, TextField } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';

export type NamedAccount = { userId: string; name: string };
/** An administrator can only select a single active account verified by Core. */
export function AccountLookup({
  value,
  disabled,
  onChange,
}: {
  value: NamedAccount | null;
  disabled: boolean;
  onChange: (account: NamedAccount | null) => void;
}) {
  const client = useCoreClient();
  const [draft, setDraft] = useState('');
  const name = draft.trim();
  const lookup = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async () => {
      try {
        const person = await client.operations['user.lookup']({ selector: { displayName: name } });
        const label = person.displayName?.trim();
        if (!label || label !== name || label === person.userId || person.status !== 'active')
          throw new Error();
        return { userId: person.userId, name: label };
      } catch {
        throw new Error('Could not verify one active account. Check the exact display name.');
      }
    },
  });
  return (
    <>
      <TextField
        label="Exact display name"
        value={draft}
        isDisabled={disabled || lookup.isPending}
        onChange={(value) => {
          setDraft(value);
          lookup.reset();
          onChange(null);
        }}
      />
      <Button
        variant="secondary"
        isDisabled={
          disabled ||
          lookup.isPending ||
          !name ||
          name.includes('@') ||
          redactSecretShapedText(name) !== name
        }
        onPress={() => {
          onChange(null);
          lookup.mutate(undefined, { onSuccess: onChange });
        }}
      >
        Find account
      </Button>
      {lookup.isError ? <InlineAlert message={lookup.error.message} /> : null}
      {value ? <p className="[overflow-wrap:anywhere]">Verified account · {value.name}</p> : null}
    </>
  );
}
