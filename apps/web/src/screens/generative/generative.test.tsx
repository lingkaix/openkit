import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { isSurfaceLive } from '../../app/flags';
import { surfaceById } from '../../app/surfaces';
import { A2UI_CATALOG, isWhitelisted } from './catalog';
import { FALLBACK_SAMPLE, READY_SAMPLE, unknownComponentDocument } from './fixtures';
import { GenerativeScreen } from './GenerativeScreen';
import { A2UIRenderer, PlainContentFallback } from './index';
import { renderA2UINode } from './render';
import { resolveRenderState } from './states';

/** Minimal client — generative shell uses fixtures only. */
function makeClient(): CoreClient {
  return {
    app: {},
    core: {
      meta: vi.fn().mockResolvedValue({}),
    },

    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [].map((workspace) => ({
          workspace,
          isOwner: true,
          membershipStatus: 'active',
          accessCause: 'membership',
          membershipRevision: 1,
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          registryRevision: 1,
        })),
      } satisfies Awaited<ReturnType<CoreClient['operations']['workspace.list']>>),
    },
  } as unknown as CoreClient;
}

function Providers({ children, path }: { children: ReactNode; path: string }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={makeClient()}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('WP-9 generative surface — unpublished render shell', () => {
  it('keeps generative Tier C and not live', () => {
    const surface = surfaceById('generative');
    expect(surface).toBeDefined();
    expect(surface?.tier).toBe('C');
    expect(surface?.board).toBe('13');
    expect(surface?.wp).toBe('WP-9');
    expect(isSurfaceLive(surface!)).toBe(false);
  });
});

describe('WP-9 three-state render model', () => {
  it('resolves streaming when streaming flag is set', () => {
    expect(resolveRenderState({ streaming: true, document: READY_SAMPLE })).toBe('streaming');
  });

  it('resolves ready for a fully whitelisted document', () => {
    expect(resolveRenderState({ streaming: false, document: READY_SAMPLE })).toBe('ready');
  });

  it('resolves fallback when any node type is unknown', () => {
    expect(resolveRenderState({ streaming: false, document: FALLBACK_SAMPLE })).toBe('fallback');
  });

  it('streaming state shows skeleton', () => {
    render(<A2UIRenderer state="streaming" document={READY_SAMPLE} />);
    expect(screen.getByRole('status', { name: /loading/i })).toBeInTheDocument();
  });

  it('ready state renders whitelisted sample (card + button labels)', () => {
    render(<A2UIRenderer state="ready" document={READY_SAMPLE} />);
    expect(screen.getByText('Weekly pricing refresh')).toBeInTheDocument();
    expect(screen.getByText('Cancel')).toBeInTheDocument();
    expect(screen.getByText('Create automation')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('unknown component type shows plain content fallback, never an error card', () => {
    const { container } = render(
      <A2UIRenderer state="fallback" document={unknownComponentDocument} />
    );
    expect(screen.getByText(/chart type that isn't in the OpenKit catalog/i)).toBeInTheDocument();
    expect(screen.getByText(/Northwind/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(container.querySelector('[data-a2ui-fallback]')).not.toBeNull();
  });

  it('renderA2UINode degrades unknown types to PlainContentFallback', () => {
    const { container } = render(
      <div>{renderA2UINode({ type: 'ExoticWidget', content: 'plain payload only' })}</div>
    );
    expect(screen.getByText('plain payload only')).toBeInTheDocument();
    expect(container.querySelector('[data-a2ui-fallback]')).not.toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('WP-9 whitelist catalog', () => {
  it('whitelists only the native eight-component catalog', () => {
    expect(isWhitelisted('Card')).toBe(true);
    expect(isWhitelisted('Button')).toBe(true);
    expect(isWhitelisted('Text')).toBe(true);
    expect(isWhitelisted('TextField')).toBe(true);
    expect(isWhitelisted('CheckBox')).toBe(true);
    expect(isWhitelisted('Row')).toBe(true);
    expect(isWhitelisted('Column')).toBe(true);
    expect(isWhitelisted('List')).toBe(true);
    expect(isWhitelisted('Chart')).toBe(false);
    expect(isWhitelisted('EmbeddedFrame')).toBe(false);
    expect(isWhitelisted('Select')).toBe(false);
    expect(Object.keys(A2UI_CATALOG)).toHaveLength(8);
  });
});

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

describe('WP-9 GenerativeScreen demo composition', () => {
  it('shows all three states on the demo page', () => {
    render(
      <Providers path="/generative">
        <GenerativeScreen />
      </Providers>
    );
    expect(screen.getByRole('heading', { name: 'Generative UI' })).toBeInTheDocument();
    expect(screen.getByText(/streaming skeleton/i)).toBeInTheDocument();
    expect(screen.getByText(/rendered · whitelist/i)).toBeInTheDocument();
    expect(screen.getByText(/plain-content fallback/i)).toBeInTheDocument();
    expect(screen.getByRole('status', { name: /loading/i })).toBeInTheDocument();
    expect(screen.getByText('Weekly pricing refresh')).toBeInTheDocument();
    expect(screen.getByText('Create automation')).toBeInTheDocument();
    expect(screen.getByText(/Automation created/i)).toBeInTheDocument();
  });
});
