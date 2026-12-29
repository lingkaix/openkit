import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { A2UIRenderer, PlainContentFallback } from './index';

describe('Generated interfaces — plain content (DESIGN.md §10.8)', () => {
  it('preserves known siblings and displays unknown content as inert text', () => {
    const content = 'Prices <iframe></iframe><script>plain text</script>';
    const root = {
      type: 'Card',
      children: [
        { type: 'Text', content: 'Quarterly comparison' },
        { type: 'Chart', content },
      ],
    };
    const { container } = render(<A2UIRenderer state="fallback" document={{ root }} />);
    expect(screen.getByText('Quarterly comparison')).toBeInTheDocument();
    expect(screen.getByRole('note').textContent).toBe(content);
    expect(container.querySelector('iframe, script')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['EmbeddedFrame', 'Select'])('shows the supplied note when %s has no content', (type) => {
    const root = { type, props: { note: 'Read the attached report' } };
    const { container } = render(<A2UIRenderer state="fallback" document={{ root }} />);
    expect(screen.getByRole('note')).toHaveTextContent('Read the attached report');
    expect(container.querySelector('iframe, script, select')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('identifies an unsupported component with no supplied content', () => {
    const root = { type: 'ExoticWidget' };
    render(<A2UIRenderer state="fallback" document={{ root }} />);
    expect(screen.getByRole('note')).toHaveTextContent('ExoticWidget');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('WP-9 no arbitrary-code / no iframe path', () => {
  it('PlainContentFallback keeps script and iframe markup as literal text', () => {
    const content =
      'safe plain text <iframe src="https://example.invalid"></iframe><script>throw new Error("must stay text")</script>';
    const { container } = render(<PlainContentFallback content={content} />);
    expect(container.querySelector('iframe, script')).toBeNull();
    expect(screen.getByText(content)).toBeInTheDocument();
    expect(container.textContent).toBe(content);
  });
});
