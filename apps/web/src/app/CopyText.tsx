import { useState } from 'react';
import { Button, type ButtonSize, type ButtonVariant, InlineAlert } from '../primitives';

/** Keep one-time values behind their existing reveal control when manual copying is needed. */
export function CopyText({
  value,
  revealed,
  size = 'md',
  label = 'Copy',
  variant = 'secondary',
  expired,
}: {
  value: string;
  revealed: boolean;
  size?: ButtonSize;
  label?: string;
  variant?: ButtonVariant;
  expired?: () => boolean;
}) {
  const [copy, setCopy] = useState<'busy' | 'done' | 'failed'>();
  const manual = revealed
    ? 'Select the text and copy it manually.'
    : 'Reveal the value, then select the text and copy it manually.';
  if (!navigator.clipboard?.writeText) return <p role="status">{manual}</p>;

  async function copyValue() {
    if (expired?.()) return;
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
        variant={variant}
        size={size}
        isDisabled={copy === 'busy'}
        onPress={() => void copyValue()}
      >
        {label}
      </Button>
    </>
  );
}
