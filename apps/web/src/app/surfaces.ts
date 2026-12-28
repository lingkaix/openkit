import type { IconName } from '../primitives';

/**
 * Surface catalog — the single registry that drives the route tree, the sidebar
 * navigation, and feature-flag gating (DESIGN.md §3, §11). Each entry traces to a
 * Claude Design board frame. Tier is the §11 build tier:
 *   A — live (kernel-backed today)
 *   B — built, unpublished (contract not yet stable)
 *   C — deferred render-shell only
 */
export type Tier = 'A' | 'B' | 'C';

/**
 * Where a surface appears in the sidebar; `route-only` surfaces are reached in-context.
 * `primary` rows sit in the sidebar's top block; `workspace-compact` places are listed in
 * each Workspace group's ⋯ menu (DESIGN.md §3.1).
 */
export type NavGroup =
  | 'primary'
  | 'workspace-compact'
  | 'demos'
  | 'settings-workspace'
  | 'settings-user'
  | 'settings-server'
  | 'settings-admin'
  | 'settings-demos'
  | 'route-only';

export interface Surface {
  /** Stable slug + React key. */
  id: string;
  /** Human title shown in nav and headers. */
  title: string;
  /** React Router path. */
  path: string;
  /** Build tier; only `A` may be published in navigation and routing. */
  tier: Tier;
  /** Sidebar placement. */
  nav: NavGroup;
  /** Leading nav glyph. */
  icon?: IconName;
  /** Claude Design board frame(s) this surface projects (traceability). */
  board: string;
  /** Work package that builds the real screen. */
  wp: string;
  /** Workspace kinds that must not see this destination; omitted means every kind. */
  excludeWorkspaceKinds?: readonly string[];
  accountSection?: 'access-tokens' | 'my-admin-access' | 'vault' | 'vault-admin';
}

export const SURFACES: Surface[] = [
  // Tier A — primary destinations
  {
    id: 'needs-you',
    title: 'Needs you',
    path: '/needs-you',
    tier: 'A',
    nav: 'route-only',
    icon: 'home',
    board: '07',
    wp: 'WP-6',
  },
  {
    id: 'agents',
    title: 'Agents',
    path: '/agents',
    tier: 'A',
    nav: 'route-only',
    icon: 'agents',
    board: '08',
    wp: 'WP-6',
  },
  {
    id: 'assistant',
    title: 'Personal Assistant',
    path: '/assistant',
    tier: 'A',
    nav: 'route-only',
    icon: 'chat',
    board: '01',
    wp: 'WEB-UX B1',
  },
  {
    id: 'search',
    title: 'Search',
    path: '/search',
    tier: 'A',
    nav: 'route-only',
    icon: 'search',
    board: '12',
    wp: 'WEB-UX B1',
  },
  {
    id: 'new',
    title: 'New',
    path: '/new',
    tier: 'A',
    nav: 'route-only',
    icon: 'add',
    board: '01',
    wp: 'WP-4',
  },
  {
    id: 'knowledge',
    title: 'Knowledge',
    path: '/knowledge',
    tier: 'A',
    nav: 'primary',
    icon: 'book',
    board: '14',
    wp: 'WP-6',
  },
  {
    id: 'artifacts',
    title: 'Artifacts',
    path: '/artifacts',
    tier: 'A',
    nav: 'primary',
    icon: 'file',
    board: '12',
    wp: 'WP-5',
  },
  {
    id: 'settings',
    title: 'General',
    path: '/settings/general',
    tier: 'A',
    nav: 'settings-workspace',
    icon: 'settings',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'catalog',
    title: 'Catalog',
    path: '/catalog',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'connect',
    board: '08',
    wp: 'WP-7',
  },
  {
    id: 'workspace-changes',
    title: 'Workspace changes',
    path: '/workspace-changes',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'file',
    board: '07',
    wp: 'WP-7',
    excludeWorkspaceKinds: ['quick-chat'],
  },
  {
    id: 'recovery',
    title: 'Recovery',
    path: '/recovery',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'retry',
    board: '07',
    wp: 'WP-7',
  },
  {
    id: 'archived-threads',
    title: 'Archived threads',
    path: '/workspace/archived',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'archive',
    board: '07',
    wp: 'WP-4',
  },
  // Tier A — reached in-context (route-only)
  {
    // One Thread route for Chat, Task and Goal (DESIGN.md §3.1); /chat/, /tasks/, /goals/ redirect.
    id: 'thread',
    title: 'Thread',
    path: '/w/:workspaceId/t/:threadId',
    tier: 'A',
    nav: 'route-only',
    board: '02/03/04/05/05b/05c/06/21',
    wp: 'WEB-UX B1',
  },
  {
    id: 'run-environment',
    title: 'How this run started',
    path: '/w/:workspaceId/t/:threadId/runs/:turnId/environment',
    tier: 'A',
    nav: 'route-only',
    board: '02/03',
    wp: 'gh-652',
  },
  {
    id: 'permission-decision',
    title: 'Permission decision',
    path: '/w/:workspaceId/decisions/:decisionId',
    tier: 'A',
    nav: 'route-only',
    board: '17',
    wp: 'gh-652',
  },
  {
    id: 'artifact-review',
    title: 'Artifact review',
    path: '/w/:workspaceId/t/:threadId/artifacts/:artifactId',
    tier: 'A',
    nav: 'route-only',
    board: '12',
    wp: 'WP-5',
  },
  {
    id: 'material',
    title: 'Material',
    path: '/materials/:workspaceId/:threadId/:materialId?',
    tier: 'A',
    nav: 'route-only',
    board: '05c/12/11/22',
    wp: 'WP-5',
  },
  {
    id: 'first-run',
    title: 'Welcome',
    path: '/first-run',
    tier: 'A',
    nav: 'route-only',
    board: '18',
    wp: 'WP-6',
  },

  // Tier A — fixed-interval lifecycle and history
  {
    id: 'automations',
    title: 'Automations',
    path: '/automations',
    tier: 'A',
    nav: 'primary',
    icon: 'automations',
    board: '09/11/22',
    wp: 'WP-8',
  },
  // Tier C — deferred render-shell only
  {
    id: 'generative',
    title: 'Generative UI',
    path: '/generative',
    tier: 'C',
    nav: 'demos',
    icon: 'generative',
    board: '13',
    wp: 'WP-9',
  },

  // Settings (Tier A core)
  {
    id: 'account',
    title: 'Account',
    path: '/settings/account',
    tier: 'A',
    nav: 'settings-user',
    icon: 'settings',
    board: '18/10/11/22',
    wp: 'WP-8',
  },
  {
    id: 'appearance',
    title: 'Appearance',
    path: '/settings/appearance',
    tier: 'A',
    nav: 'settings-user',
    icon: 'view',
    board: '22',
    wp: 'WP-3',
  },
  {
    id: 'my-admin-access',
    accountSection: 'my-admin-access',
    title: 'My admin access',
    path: '/settings/admin-access',
    tier: 'A',
    nav: 'settings-user',
    icon: 'key',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'new-workspace',
    title: 'New workspace',
    path: '/settings/workspaces/new',
    tier: 'A',
    nav: 'settings-user',
    icon: 'add',
    board: '07',
    wp: 'WP-6',
  },
  {
    id: 'portability',
    title: 'Portability',
    path: '/settings/portability',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'folder',
    board: '07',
    wp: 'WP-7',
  },
  {
    id: 'configuration',
    title: 'Configuration',
    path: '/settings/configuration',
    tier: 'A',
    nav: 'settings-server',
    icon: 'file',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'app-update',
    title: 'App update',
    path: '/settings/app-update',
    tier: 'A',
    nav: 'settings-server',
    icon: 'retry',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'ai-interface',
    title: 'Models and providers',
    path: '/settings/gateway',
    tier: 'A',
    nav: 'settings-server',
    icon: 'connect',
    board: '20',
    wp: 'WP-7',
  },
  {
    id: 'vault',
    accountSection: 'vault',
    title: 'Vault',
    path: '/workspace/vault',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'key',
    board: '15',
    wp: 'WP-7',
  },
  {
    id: 'usage',
    title: 'Usage & audit',
    path: '/workspace/usage',
    tier: 'A',
    nav: 'workspace-compact',
    icon: 'usage',
    board: '17',
    wp: 'WP-7',
  },
  {
    id: 'diagnostics',
    title: 'Diagnostics',
    path: '/settings/diagnostics',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'file',
    board: '11',
    wp: 'WEB-UX A0',
  },
  {
    id: 'server-operations',
    title: 'Server operations',
    path: '/settings/server-operations',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'settings',
    board: '10/11/22',
    wp: 'P28',
  },
  {
    id: 'hosts',
    title: 'Hosts',
    path: '/settings/hosts',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'connect',
    board: '10/11/22',
    wp: 'P28',
  },
  {
    id: 'administration',
    title: 'Administration',
    path: '/settings/administration',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'settings',
    board: '10/11',
    wp: 'WP-7',
  },
  {
    id: 'access-tokens',
    accountSection: 'access-tokens',
    title: 'Credentials',
    path: '/settings/access-tokens',
    tier: 'A',
    nav: 'settings-user',
    icon: 'key',
    board: '10',
    wp: 'WP-7',
  },

  {
    id: 'server-audit',
    title: 'Server audit',
    path: '/settings/server-audit',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'usage',
    board: '10/17',
    wp: 'WP-7',
  },

  {
    id: 'shared-mcp',
    title: 'Shared MCP',
    path: '/settings/shared-mcp',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'connect',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'outside-systems',
    title: 'Outside systems',
    path: '/settings/outside-systems',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'connect',
    board: '10',
    wp: 'Sprint C',
  },
  {
    id: 'vault-admin',
    accountSection: 'vault-admin',
    title: 'Vault administration',
    path: '/settings/vault-admin',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'key',
    board: '10',
    wp: 'WP-7',
  },

  {
    id: 'data-root-backup',
    title: 'Deployment backup',
    path: '/settings/data-root-backup',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'retry',
    board: '10',
    wp: 'WP-7',
  },

  {
    id: 'workspace-access-recovery',
    title: 'Workspace access recovery',
    path: '/settings/workspace-access-recovery',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'key',
    board: '10',
    wp: 'WP-7',
  },
  {
    id: 'workspace-restore',
    title: 'Restore a Workspace',
    path: '/settings/workspace-restore',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'retry',
    board: '10',
    wp: 'F1',
  },
  {
    id: 'disable-user',
    title: 'Disable user',
    path: '/settings/disable-user',
    tier: 'A',
    nav: 'settings-admin',
    icon: 'key',
    board: '10',
    wp: 'WP-7',
  },

  // Current-user channel settings.
  {
    id: 'channels',
    title: 'My channels',
    path: '/settings/channels',
    tier: 'A',
    nav: 'settings-user',
    icon: 'chat',
    board: '16',
    wp: 'WP-8',
  },
];

/** Look up a surface by id. */
export function surfaceById(id: string): Surface | undefined {
  return SURFACES.find((s) => s.id === id);
}

/** Surfaces in a given sidebar group, in declaration order. */
export function surfacesInGroup(group: NavGroup, workspaceKind?: string): Surface[] {
  return SURFACES.filter((s) => {
    if (s.nav !== group) return false;
    if (
      workspaceKind &&
      s.excludeWorkspaceKinds &&
      s.excludeWorkspaceKinds.includes(workspaceKind)
    ) {
      return false;
    }
    return true;
  });
}
