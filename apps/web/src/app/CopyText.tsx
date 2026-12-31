import { useState } from 'react';
import { Button, type ButtonSize, InlineAlert } from '../primitives';

/** Keep one-time values behind their existing reveal control when manual copying is needed. */
export function CopyText({
  value,
  revealed,
  size = 'md',
}: {
  value: string;
  revealed: boolean;
  size?: ButtonSize;
}) {
  const [copy, setCopy] = useState<'busy' | 'done' | 'failed'>();
  const manual = revealed
    ? 'Select the text and copy it manually.'
    : 'Reveal the value, then select the text and copy it manually.';
  if (!navigator.clipboard?.writeText) return <p role="status">{manual}</p>;

  async function copyValue() {
    setCopy('busy');
    try {
      await navigator.clipboard.writeText(value);
      setCopy('done');
    } catch {
      setCopy('failed');
    }
  }

  return (
    <>
      {copy === 'done' ? <p role="status">Copied to clipboard.</p> : null}
      {copy === 'failed' ? <InlineAlert message={`Couldn't copy. ${manual}`} /> : null}
      <Button
        variant="secondary"
        size={size}
        isDisabled={copy === 'busy'}
        onPress={() => void copyValue()}
      >
        Copy
      </Button>
    </>
  );
}
