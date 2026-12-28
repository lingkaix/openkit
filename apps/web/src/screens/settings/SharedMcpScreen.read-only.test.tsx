import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SharedMcpScreen } from './SharedMcpScreen';

// Policy / Technical Administration. Web inspection must not publish or contact supply.
function setup(retained = false) {
  const digest = `sha256:${'a'.repeat(64)}`;
  const entry = {
    id: 'example',
    displayName: 'Example',
    availability: 'available',
    enabled: false,
    currentVersionDigest: digest,
    allowedTools: ['read'],
    bindingRevision: 3,
    schemaPolicy: 'tracking',
    transportKind: retained ? 'stdio' : 'http',
    ...(retained
      ? { inactive: { reason: 'stdio-inactive', instruction: 'Create a new HTTP entry.' } }
      : {}),
  };
  const declaration = retained
    ? { kind: 'stdio', command: 'node', args: ['old server.js', '--offline'] }
    : { kind: 'http', endpoint: 'https://example.invalid/mcp' };
  const list = vi.fn().mockResolvedValue({ entries: [entry], revision: 7 });
  const operations = {
    'administration.server-mcp-list': list,
    'administration.server-mcp-read': vi.fn().mockResolvedValue({
      entry,
      revision: 7,
      versions: [{ digest, createdAt: '2026-10-16T12:00:00Z', declaration }],
    }),
    'administration.mcp-discovery-preview': vi.fn(),
    'administration.server-mcp-update-binding': vi.fn(),
  };
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider
        client={
          { core: { meta: vi.fn().mockResolvedValue({}) }, operations } as unknown as CoreClient
        }
      >
        <SharedMcpScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { list, operations };
}
async function inspect() {
  await userEvent.click(await screen.findByRole('button', { name: 'Inspect Example' }));
  await screen.findByText(/Catalog revision 7/);
}
it('shows current supply without configuration, preview, or allowed-without-policy claims', async () => {
  const { operations } = setup();
  await inspect();
  expect(screen.getByText(/Configured tools · read/)).toBeVisible();
  expect(screen.getByText('https://example.invalid/mcp')).toBeVisible();
  expect(screen.queryByText(/Allowed tools/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /preview|create|enable|bind|stage|select|remove|add/i })
  ).not.toBeInTheDocument();
  expect(operations['administration.mcp-discovery-preview']).not.toHaveBeenCalled();
  expect(operations['administration.server-mcp-update-binding']).not.toHaveBeenCalled();
});
it('omits retired stdio command settings and keeps inspection read-only', async () => {
  setup(true);
  await inspect();
  expect(screen.queryByText(/Retained stdio command/i)).not.toBeInTheDocument();
  expect(screen.queryByText('["old server.js","--offline"]')).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /preview|enable|bind|stage/i })
  ).not.toBeInTheDocument();
});
it('hides cached supply on a current denial', async () => {
  const { list } = setup();
  await inspect();
  list.mockRejectedValue(new ApiCallError(403, 'untrusted private failure'));
  await userEvent.click(screen.getByRole('button', { name: 'Reload current configuration' }));
  expect(await screen.findByText('Shared MCP administration access denied')).toBeVisible();
  expect(screen.queryByText('Example')).not.toBeInTheDocument();
  expect(screen.queryByText(/Catalog revision/)).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('untrusted private failure');
});
