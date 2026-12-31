import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { generatePath, MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from './app/core-client';
import { isSurfaceLive } from './app/flags';
import { AppProviders } from './app/providers';
import { AppRoutes } from './app/routes';
import { SURFACES } from './app/surfaces';
import { useThemeStore } from './app/theme-store';
import {
  page,
  THREAD,
  TURN,
  thread,
  client as timelineClient,
  USER,
  WS,
} from './screens/chat/timeline/__fixtures__/tw57fix';
import { tw8Fixture } from './screens/chat/timeline/tw8-verify-fixture';
import { useWorkspaceStore } from './screens/workspace-store';

/**
 * Builds the shell's minimal Core Client fake.
 *
 * @param metaOk Whether the connection probe succeeds.
 * @param workspaces Authorized Workspaces returned by discovery.
 * @returns A client fake for rendered shell checks.
 */
function makeClient(
  metaOk: boolean,
  workspaces = [{ id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' }]
): CoreClient {
  return {
    core: {
      meta: metaOk ? vi.fn().mockResolvedValue({}) : vi.fn().mockRejectedValue(new Error('down')),
    },
    operations: {
      'credential.list': vi.fn().mockRejectedValue(
        new ApiCallError(403, 'Server-admin authority is required.', {
          code: 'forbidden',
        })
      ),

      'config.list': vi.fn().mockRejectedValue(
        new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        })
      ),
      'provider-subscription.provider-list': vi.fn().mockRejectedValue(
        new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        })
      ),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.dashboard': vi.fn().mockResolvedValue({ recentCompletions: [] }),
      'workspace.resources': vi.fn().mockResolvedValue({
        knowledge: [],
        skills: [],
        agents: [],
        models: [],
      }),
      'workspace.list': vi
        .fn()
        .mockResolvedValueOnce({
          items: workspaces.map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        })
        .mockImplementation(
          vi.fn().mockResolvedValue({
            items: workspaces.map((workspace) => ({
              membershipStatus: 'active' as const,
              accessCause: 'membership' as const,
              workspace,
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            })),
          })
        ),
    },
  } as unknown as CoreClient;
}

/**
 * Renders one application route with isolated server state.
 *
 * @param path Initial route.
 * @param options Connection and authorized-Workspace responses.
 */
async function renderAt(
  path: string,
  {
    metaOk = true,
    workspaces,
    client = makeClient(metaOk, workspaces),
  }: {
    metaOk?: boolean;
    workspaces?: { id: string; name: string }[];
    client?: CoreClient;
  } = {}
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  await screen.findByRole('navigation');
}

beforeEach(() => {
  localStorage.clear();
  useThemeStore.setState({ theme: 'system' });
  delete document.documentElement.dataset.colorScheme;
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('app shell — published destinations (DESIGN.md §§3.1, 11)', () => {
  const artifact = tw8Fixture(WS, THREAD).head;
  const params = {
    workspaceId: WS,
    threadId: THREAD,
    turnId: TURN,
    artifactId: artifact.id,
    decisionId: 'pd_1',
    materialId: 'mat_00000000-0000-7afa-a16b-33440db6a104',
  };

  type Destination = string | { text: RegExp } | { section: string } | { denied: string };

  // Public addresses and the destination visible in the main panel.
  const destinations: Record<string, Destination> = {
    '/needs-you': 'Needs you',
    '/agents': 'Agents',
    '/assistant': { text: /no personal Workspace yet/i },
    '/search': 'Search',
    '/new': 'What can we get done?',
    '/knowledge': 'Knowledge',
    '/artifacts': 'Artifacts',
    '/settings/general': 'General',
    '/catalog': 'Catalog',
    '/workspace-changes': 'Workspace changes',
    '/recovery': 'Recovery',
    '/workspace/archived': 'Archived threads',
    '/w/:workspaceId/t/:threadId': 'Release discussion',
    '/w/:workspaceId/t/:threadId/runs/:turnId/environment': 'How this run started',
    '/w/:workspaceId/decisions/:decisionId': 'Permission decision',
    '/w/:workspaceId/t/:threadId/artifacts/:artifactId': { text: /^No artifact review$/i },
    '/materials/:workspaceId/:threadId/:materialId?': 'Material',
    '/first-run': "You're set",
    '/automations': 'Automations',
    '/settings/account': 'Account',
    '/settings/appearance': 'Appearance',
    '/settings/admin-access': { section: 'My admin access' },
    '/settings/workspaces/new': 'New workspace',
    '/settings/portability': 'Portability',
    '/settings/configuration': { denied: 'Configuration' },
    '/settings/app-update': { denied: 'App update' },
    '/settings/gateway': { denied: 'Models and providers' },
    '/workspace/vault': { section: 'Vault' },
    '/workspace/usage': 'Usage & audit',
    '/settings/diagnostics': 'Diagnostics',
    '/settings/server-operations': 'Server operations',
    '/settings/hosts': { denied: 'Hosts' },
    '/settings/administration': { denied: 'Administration' },
    '/settings/access-tokens': { section: 'Credentials' },
    '/settings/server-audit': 'Server audit',
    '/settings/shared-mcp': 'Shared MCP',
    '/settings/outside-systems': 'Outside systems',
    '/settings/vault-admin': { section: 'Vault administration' },
    '/settings/data-root-backup': 'Create and verify backups',
    '/settings/workspace-access-recovery': { denied: 'Workspace access recovery' },
    '/settings/workspace-restore': { denied: 'Restore a Workspace' },
    '/settings/disable-user': { denied: 'Disable user' },
    '/settings/channels': 'My channels',
  };

  function destinationClient(pattern: string): CoreClient {
    const project = { id: WS, name: 'Market research', kind: 'general' };
    const base = makeClient(true, [project]);

    if (pattern === '/w/:workspaceId/t/:threadId') {
      const discussion = { ...thread(), name: 'Release discussion' };
      return timelineClient({
        ...base.operations,
        'thread.read': async () => discussion,
        'thread.timeline': async () => page('Review the release notes'),
        'conversation.targets': async () => ({
          workspaceId: WS,
          threadId: THREAD,
          targets: [],
          defaultTargetRef: null,
        }),
        'worker-environment.list': async () => ({ items: [] }),
        'artifact.list': async () => ({ items: [] }),
      });
    }

    // Use an eligible session for the two restricted Account disclosures.
    const admin = pattern === '/settings/admin-access' || pattern === '/settings/vault-admin';
    const owned = {
      kind: 'access-token',
      id: 'owner',
      record: {
        ownerUserId: USER,
        scope: 'server-admin',
        status: 'active',
        workspaceIds: [],
      },
    };

    return {
      ...base,
      auth: {
        email: {
          getSession: async () => ({ user: { id: USER, name: 'Route reader' } }),
        },
      },
      operations: {
        ...base.operations,
        'caller.read': async () => ({
          userId: USER,
          credential: { kind: 'session', scope: null },
        }),
        'credential.list': async () => ({
          items: admin ? [owned] : [],
          canManageServerCredentials: admin,
        }),
        'token.my-admin-list': async () => ({ items: [] }),
        'workspace.my-invitation-list': async () => ({ items: [] }),
        'artifact.list': async () => ({ items: [] }),
        'channel.list': async () => ({
          channels: [],
          connections: [],
          connectionOwners: [{ kind: 'user', id: USER }],
          programs: [],
        }),
        'channel.pair-list': async () => ({ pairs: [], offers: [] }),
        'artifact.read': async () => artifact,
        'artifact.review-list': async () => ({ reviews: [] }),
      },
    } as unknown as CoreClient;
  }

  // Keep known public addresses covered even if a catalog entry disappears.
  // Every newly published address also needs a destination observation.
  const paths = new Set(Object.keys(destinations));
  for (const surface of SURFACES) {
    if (isSurfaceLive(surface)) paths.add(surface.path);
  }

  it.each([...paths])('opens the published destination at %s', async (pattern) => {
    const expected = destinations[pattern];
    if (!expected) throw new Error(`Missing destination observation for ${pattern}`);

    await renderAt(generatePath(pattern, params), {
      client: destinationClient(pattern),
    });

    const main = within(screen.getByRole('main', { name: 'Workspace' }));

    if (pattern === '/settings/channels') {
      expect(await main.findByText('No channels yet')).toBeVisible();
    }
    if (typeof expected === 'string') {
      expect(await main.findByRole('heading', { level: 1, name: expected })).toBeVisible();
    } else if ('text' in expected) {
      expect(await main.findByText(expected.text)).toBeVisible();
    } else if ('section' in expected) {
      expect(await main.findByRole('heading', { level: 1, name: 'Account' })).toBeVisible();
      expect(await main.findByRole('heading', { name: expected.section })).toBeVisible();
    } else {
      expect(await main.findByRole('heading', { level: 1, name: expected.denied })).toBeVisible();
      expect(await main.findByText('Access denied')).toBeVisible();
    }
  });

  it('renders a not-found page for an unknown route', async () => {
    await renderAt('/nope');
    expect(screen.getByText(/doesn't exist/i)).toBeInTheDocument();
  });

  it.each([
    '/attention',
    '/chat',
    '/chat/w-1/t-1',
    '/tasks/w-1/t-1',
    '/goals/w-1/t-1',
    '/goals/w-1/t-1/artifacts/a-1',
  ])('shows Not found at the retired address %s without redirecting', async (path) => {
    // Use the browser router so the route and the address bar agree on entry.
    const previous = { url: window.location.href, state: window.history.state };
    window.history.replaceState(null, '', path);
    try {
      render(
        <AppProviders client={destinationClient(path)}>
          <AppRoutes />
        </AppProviders>
      );
      const main = within(await screen.findByRole('main', { name: 'Workspace' }));
      expect(window.location.href).toBe(new URL(path, previous.url).href);
      expect(main.getByRole('heading', { name: 'Not found' })).toBeVisible();
    } finally {
      window.history.replaceState(previous.state, '', previous.url);
    }
  });
});

describe('app shell — build-tier gating (DESIGN.md §11)', () => {
  // DESIGN.md §11 keeps the review page unpublished even if its catalog tier changes.
  const unpublishedPaths = [
    { path: '/generative', title: 'Generative UI' },
    ...SURFACES.filter((surface) => surface.path !== '/generative' && !isSurfaceLive(surface)),
  ];

  it.each(unpublishedPaths)('does not publish $title at $path', async ({ path, title }) => {
    await renderAt(path);
    const main = within(screen.getByRole('main', { name: 'Workspace' }));
    expect(main.getByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    expect(main.queryByRole('heading', { name: title })).not.toBeInTheDocument();
  });

  it('keeps unpublished app surfaces out of navigation', async () => {
    await renderAt('/');
    for (const label of [
      'Personal Assistant',
      'Knowledge',
      'Artifacts',
      'Needs you',
      'Automations',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agents' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument();
    expect(screen.queryByText('Concept demos')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generative UI' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Components' })).not.toBeInTheDocument();
  });

  it('shows published settings without concept demos', async () => {
    await renderAt('/settings');
    expect(screen.queryByText('Concept demos')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'My channels' })).toBeInTheDocument();
  });

  it('opens the component gallery under Settings → Appearance → All components', async () => {
    await renderAt('/settings/appearance/components');
    const sections = screen.getByRole('navigation', { name: 'Settings sections' });
    expect(within(sections).getByRole('button', { name: 'Appearance' })).toHaveAttribute(
      'aria-current',
      'page'
    );
    expect(within(sections).queryByRole('button', { name: 'Components' })).not.toBeInTheDocument();
    expect(within(sections).queryByRole('button', { name: 'Debug' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Appearance' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Generative UI' })).toBeInTheDocument();
  });

  it('redirects the retired Debug address to Diagnostics with a link to the gallery', async () => {
    await renderAt('/settings/debug');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Diagnostics' })
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Appearance → All components' })).toHaveAttribute(
      'href',
      '/settings/appearance/components'
    );
  });

  it('mounts the deployment configuration editor under Settings without a credential prompt', async () => {
    await renderAt('/settings/configuration');
    expect(screen.getByRole('navigation')).toHaveAccessibleName('Settings sections');
    expect(screen.getByRole('heading', { name: 'Configuration' })).toBeInTheDocument();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('mounts App update administration under Settings without a credential prompt', async () => {
    await renderAt('/settings/app-update');
    expect(screen.getByRole('navigation')).toHaveAccessibleName('Settings sections');
    expect(screen.getByRole('heading', { name: 'App update' })).toBeInTheDocument();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Prepare' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('mounts the published Gateway under Settings without a credential prompt', async () => {
    await renderAt('/settings/ai-interface');
    expect(screen.getByRole('navigation')).toHaveAccessibleName('Settings sections');
    expect(screen.getByRole('heading', { name: 'Models and providers' })).toBeInTheDocument();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    expect(screen.queryByText(/status only/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Concept demos')).not.toBeInTheDocument();
  });

  it('lists Workspace places in the group menu and switches Workspaces in Settings', async () => {
    const user = userEvent.setup();
    await renderAt('/', {
      workspaces: [
        { id: 'ws_00000000-0000-703e-a6be-9a9f8ac8f52c', name: 'Authoritative Workspace' },
        { id: 'ws_00000000-0000-71f5-922f-6fd42f52f580', name: 'Other Workspace' },
      ],
    });

    expect(
      await screen.findByRole('region', { name: 'Authoritative Workspace' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Personal Assistant' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Knowledge' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Artifacts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Search' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'OpenKit' })).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByText('Conversations')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Portability' })).not.toBeInTheDocument();
    // B2: the group ⋯ menu replaces the 4x2 icon grid.
    expect(screen.queryByRole('group', { name: 'Sidebar shortcuts' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Authoritative Workspace options' }));
    const places = await screen.findByRole('menu');
    for (const name of [
      'Workspace settings',
      'Workspace changes',
      'Recovery',
      'Archived threads',
      'Vault',
      'Usage & audit',
    ]) {
      expect(within(places).getByRole('menuitem', { name })).toBeInTheDocument();
    }
    expect(
      within(places).queryByRole('menuitem', { name: 'Repositories' })
    ).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Repositories' })).not.toBeInTheDocument();
    const settings = screen.getByRole('button', { name: 'Settings' });
    expect(settings.textContent).toBe('');
    expect(screen.getAllByRole('button', { name: 'Settings' })).toHaveLength(1);
    settings.focus();
    await user.keyboard('{Enter}');
    expect(
      await screen.findByRole('navigation', { name: 'Settings sections' })
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'General' }));
    expect(screen.getByRole('navigation')).toHaveAccessibleName('Settings sections');
    expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page');

    await user.click(screen.getByRole('button', { name: 'Authoritative Workspace' }));
    await user.click(
      await screen.findByRole('menuitem', {
        name: 'Other Workspace (ws_00000000-0000-71f5-922f-6fd42f52f580)',
      })
    );
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(
      'ws_00000000-0000-71f5-922f-6fd42f52f580'
    );
    expect(await screen.findByRole('button', { name: 'Other Workspace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('button', { name: 'Account' }));
    expect(screen.getByRole('button', { name: 'Account' })).toHaveAttribute('aria-current', 'page');
  });

  it('opens existing Search from the brand-row icon instead of a pinned main strip', async () => {
    const user = userEvent.setup();
    await renderAt('/');
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('searchbox', { name: /search/i })).toBeInTheDocument();
  });

  it('keeps the Settings gear and no Workspace group without a selected workspace', async () => {
    await renderAt('/', { workspaces: [] });
    const user = userEvent.setup();
    expect(screen.queryByRole('button', { name: / options$/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(
      await screen.findByRole('navigation', { name: 'Settings sections' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'General' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Repositories' })).not.toBeInTheDocument();
  });
});

describe('app shell — theme lives in Settings, not a header (DESIGN.md §4.5)', () => {
  it('redirects an admitted /login visit to Needs you', async () => {
    await renderAt('/login');
    expect(await screen.findByRole('heading', { name: 'Needs you' })).toBeInTheDocument();
  });

  it('syncs the Dark scheme from another tab', async () => {
    await renderAt('/settings/appearance');
    localStorage.setItem(
      'openkit-theme',
      JSON.stringify({ state: { theme: 'dark', style: 'classic' }, version: 2 })
    );
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'openkit-theme' }));
    });
    expect(document.documentElement).toHaveAttribute('data-color-scheme', 'dark');
    expect(screen.getByRole('radio', { name: /^Dark/ })).toBeChecked();
  });

  it('offers no theme switcher on the home surface', async () => {
    await renderAt('/');
    expect(screen.queryByRole('radio', { name: /^Dark/ })).not.toBeInTheDocument();
  });

  it('follows the system by default and persists a Light or Dark choice', async () => {
    const user = userEvent.setup();
    await renderAt('/settings/appearance');
    expect(screen.getByRole('radio', { name: /^System/ })).toBeChecked();
    expect(document.documentElement).not.toHaveAttribute('data-color-scheme');

    await user.click(screen.getByRole('radio', { name: /^Dark/ }));
    expect(useThemeStore.getState().theme).toBe('dark');
    expect(document.documentElement).toHaveAttribute('data-color-scheme', 'dark');
    expect(localStorage.getItem('openkit-theme')).toContain('"dark"');

    await user.click(screen.getByRole('radio', { name: /^System/ }));
    expect(document.documentElement).not.toHaveAttribute('data-color-scheme');
  });
});

describe('app shell — disconnected affordance (DESIGN.md §9.12)', () => {
  it('shows a global banner when the runtime is unreachable', async () => {
    await renderAt('/', { metaOk: false });
    // useConnection retries once, so the error (and banner) can arrive after ~1s.
    expect(await screen.findByText(/Offline/i, undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it('stays silent while connected', async () => {
    await renderAt('/', { metaOk: true });
    await waitFor(() => expect(screen.queryByText(/Offline/i)).not.toBeInTheDocument());
  });
});
