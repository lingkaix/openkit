import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { DiffView } from './DiffView';
import { INLINE_OUTPUT_BYTE_CAP } from './inline-output';

it('withholds over-cap exact text in diff panes', () => {
  const large = 'x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1);
  render(<DiffView before="small" after={large} beforeLabel="Before" afterLabel="After" />);
  expect(screen.getByText('small')).toBeInTheDocument();
  expect(screen.queryByText(large)).not.toBeInTheDocument();
  expect(screen.getByText('This output is over 1 MB.')).toBeInTheDocument();
});
