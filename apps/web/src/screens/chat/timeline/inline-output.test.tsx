import { ItemSchema } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  capInlineOutput,
  INLINE_OUTPUT_BYTE_CAP,
  INLINE_OUTPUT_OVER_CAP_NOTICE,
  outputExceedsInlineOutputCap,
  utf8ByteLength,
} from '../../../primitives/inline-output';
import { ItemView } from '../ItemView';

describe('inline output cap', () => {
  it('keeps exactly 1 MB inline and withholds one byte over the cap', () => {
    expect(outputExceedsInlineOutputCap(INLINE_OUTPUT_BYTE_CAP)).toBe(false);
    expect(outputExceedsInlineOutputCap(INLINE_OUTPUT_BYTE_CAP + 1)).toBe(true);
    expect(outputExceedsInlineOutputCap(Number.NaN)).toBe(true);
  });

  it('measures text in UTF-8 bytes rather than JavaScript string units', () => {
    const text = `${'界'.repeat(333333)}a`;
    expect(utf8ByteLength(text)).toBe(INLINE_OUTPUT_BYTE_CAP);
    expect(outputExceedsInlineOutputCap(utf8ByteLength(`${text}a`))).toBe(true);
  });

  it('renders an existing destination for an oversized output and no dead link without one', () => {
    render(
      <div>
        {capInlineOutput(INLINE_OUTPUT_BYTE_CAP + 1, 'large output', '/artifact/download')}
        {capInlineOutput(INLINE_OUTPUT_BYTE_CAP + 1, 'large output')}
        {capInlineOutput(INLINE_OUTPUT_BYTE_CAP + 1, 'large output', '#output')}
      </div>
    );
    expect(screen.getByRole('link', { name: 'Open output' })).toHaveAttribute(
      'href',
      '/artifact/download'
    );
    expect(screen.getAllByText(INLINE_OUTPUT_OVER_CAP_NOTICE)).toHaveLength(2);
    expect(screen.queryByText('large output')).not.toBeInTheDocument();
  });

  it.each(['summary', 'detail'] as const)(
    'disables approval when the exact-effect %s exceeds 1 MB',
    (part) => {
      const item = ItemSchema.parse({
        id: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        type: 'approval-request',
        turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        status: 'completed',
        approvalRequestId: 'ap-large-effect',
        title: 'Approve a large exact effect',
        description: 'The complete effect must stay visible.',
        kind: 'permission',
        createdAt: '2026-07-21T00:00:02.000Z',
        completedAt: '2026-07-21T00:00:02.000Z',
      });
      render(
        <ItemView
          item={item}
          approvalEffect={{
            status: 'available',
            summary:
              part === 'summary'
                ? 'x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1)
                : 'Apply the retained change',
            detail: part === 'detail' ? 'x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1) : '{"exact":true}',
          }}
          onApprovalDecision={() => {}}
        />
      );
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.getByText(/Exact effect unavailable; approval disabled/)).toBeInTheDocument();
      expect(screen.queryByText('x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1))).not.toBeInTheDocument();
    }
  );
});
