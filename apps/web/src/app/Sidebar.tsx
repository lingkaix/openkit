import { useEffect, useState } from 'react';
import { RouterProvider } from 'react-aria-components';
import { Link, type NavigateOptions, useHref, useLocation, useNavigate } from 'react-router-dom';
import {
  ActionButton,
  Avatar,
  CountBadge,
  Icon,
  Menu,
  type MenuSection,
  NavRow,
} from '../primitives';
import { DialogDepth } from '../primitives/Dialog';
import { useAccountCredentials, useAccountIdentity } from '../screens/account/session';
import { workspaceOfferText } from '../screens/account/workspace-offer-label';
import {
  useCurrentWorkspaceId,
  useMemberWorkspaces,
  useWorkspaceSummaries,
  useWorkspaces,
  workspaceBelongsToCaller,
} from '../screens/chat/data';
import { useHumanAttentionCount } from '../screens/workspace/data';
import { useWorkspaceStore } from '../screens/workspace-store';
import { NewGoalDialog, NewTaskDialog, StartWorkNotices } from './StartWorkDialogs';
import { searchShortcutLabel, useSearchPalette, usesCommandKey } from './search/SearchPalette';
import type { ThreadTypeFilter } from './sidebar/thread-tree';
import { WorkspaceThreadTree } from './sidebar/WorkspaceThreadTree';
import { type NavGroup, type Surface, surfacesInGroup } from './surfaces';

declare module 'react-aria-components' {
  interface RouterConfig {
    routerOptions: NavigateOptions;
  }
}

function BrandMark() {
  return (
    <img
      className="h-8 w-auto max-w-full object-contain"
      src={`${import.meta.env.BASE_URL}brand/openkit-wordmark.svg`}
      alt="OpenKit"
    />
  );
}

/** True when a surface's route is the one currently shown. */
function isActive(surface: Surface, pathname: string): boolean {
  if (surface.path === '/settings/general') return pathname === '/settings/general';
  return pathname === surface.path || pathname.startsWith(`${surface.path}/`);
}

function NavSection({
  group,
  heading,
  pathname,
  go,
}: {
  group: NavGroup;
  heading?: string;
  pathname: string;
  go: (path: string) => void;
}) {
  const items = surfacesInGroup(group).filter(
    (surface) => !surface.accountSection && surface.id !== 'new-workspace'
  );
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      {heading ? (
        <p className="px-3 pb-1 pt-3 text-eyebrow font-bold text-fg-muted">{heading}</p>
      ) : null}
      {items.map((surface) => (
        <NavRow
          key={surface.id}
          icon={surface.icon}
          label={surface.title}
          active={isActive(surface, pathname)}
          onPress={() => go(surface.path)}
        />
      ))}
    </div>
  );
}

/** Continues the bounded conversation list when the server returned a cursor. */
export function ConversationLoadMore({
  navigation,
  label = 'Load more',
}: {
  navigation: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => void;
  };
  /** Visible label; a screen that lists several Workspaces names the one this page continues. */
  label?: string;
}) {
  if (!navigation.hasNextPage) return null;
  return (
    <ActionButton
      isQuiet
      className="justify-start px-3"
      isDisabled={navigation.isFetchingNextPage}
      onPress={() => void navigation.fetchNextPage()}
    >
      {label}
    </ActionButton>
  );
}

/** The New action's shortcut label: ⌘N on Apple platforms, ⌃N elsewhere. */
export function newShortcutLabel(): string {
  return usesCommandKey() ? '⌘N' : '⌃N';
}

/** A dialog opened from a group ⋯ menu, bound to that group's Workspace. */
type StartRequest = { kind: 'task' | 'goal'; workspaceId: string; workspaceName: string };

const FILTERS: { id: ThreadTypeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'chat', label: 'Chats' },
  { id: 'task', label: 'Tasks' },
  { id: 'goal', label: 'Goals' },
];

/** The group ⋯ menu (DESIGN.md §3.1): Workspace places, new work here, and the type filter. */
function groupMenuSections(
  kind: string,
  filter: ThreadTypeFilter,
  archived = false
): MenuSection[] {
  const places = surfacesInGroup('workspace-compact', kind);
  return [
    {
      id: 'places',
      items: [
        { id: 'place:/settings/general', label: 'Workspace settings', icon: 'settings' },
        ...(kind === 'general'
          ? [{ id: 'place:/settings/account', label: 'Members', icon: 'settings' as const }]
          : []),
        ...places.map((surface) => ({
          id: `place:${surface.path}`,
          label: surface.title,
          icon: surface.icon,
        })),
      ],
    },
    ...(archived
      ? []
      : [
          {
            id: 'new',
            items: [
              { id: 'new:thread', label: 'New Thread here', icon: 'add' as const },
              // Until B3's composer mode control, New Task and New Goal start from here.
              { id: 'new:task', label: 'New Task', icon: 'agents' as const },
              { id: 'new:goal', label: 'New Goal', icon: 'goal' as const },
            ],
          },
        ]),
    {
      id: 'show',
      title: 'Show',
      selectedKey: `show:${filter}`,
      items: FILTERS.map((item) => ({ id: `show:${item.id}`, label: item.label })),
    },
  ];
}

/**
 * Workspace groups (DESIGN.md §3.1): one Thread list each. The selected Workspace is first and
 * open; the others follow alphabetically, closed, and load their Threads when opened.
 * Archived Workspaces stay behind one count-labelled disclosure entry.
 */
function WorkspaceGroups({ onStart }: { onStart: (request: StartRequest) => void }) {
  const navigate = useNavigate();
  const summaries = useWorkspaceSummaries();
  const workspaceId = useCurrentWorkspaceId();
  const setWorkspaceId = useWorkspaceStore((state) => state.setCurrentWorkspaceId);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [filters, setFilters] = useState<Record<string, ThreadTypeFilter>>({});
  const [archivedOpen, setArchivedOpen] = useState<boolean | null>(null);
  const memberWorkspaces = (summaries.data ?? [])
    .filter((item) => workspaceBelongsToCaller(item))
    .map((item) => item.workspace);
  const sortWorkspaces = (items: typeof memberWorkspaces) =>
    items.toSorted((a, b) =>
      a.id === workspaceId ? -1 : b.id === workspaceId ? 1 : a.name.localeCompare(b.name)
    );
  const activeWorkspaces = sortWorkspaces(
    memberWorkspaces.filter((workspace) => workspace.status !== 'archived')
  );
  const archivedWorkspaces = sortWorkspaces(
    memberWorkspaces.filter((workspace) => workspace.status === 'archived')
  );
  const selectedIsArchived = archivedWorkspaces.some((workspace) => workspace.id === workspaceId);
  const showArchived = archivedOpen ?? selectedIsArchived;

  function renderGroup(workspace: (typeof memberWorkspaces)[number]) {
    const expanded = open[workspace.id] ?? workspace.id === workspaceId;
    const filter = filters[workspace.id] ?? 'all';
    const bodyId = `workspace-group-${workspace.id}`;
    const archived = workspace.status === 'archived';
    return (
      <section key={workspace.id} aria-label={workspace.name} className="flex flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1 pl-1">
          <ActionButton
            isQuiet
            size="sm"
            aria-expanded={expanded}
            aria-controls={expanded ? bodyId : undefined}
            className="min-w-0 flex-1 justify-start gap-1 px-2 text-eyebrow font-bold text-fg-muted"
            onPress={() => setOpen({ ...open, [workspace.id]: !expanded })}
          >
            <span className="min-w-0 truncate">{workspace.name}</span>
            <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size="sm" />
          </ActionButton>
          <Menu
            icon="more"
            label={`${workspace.name} options`}
            sections={groupMenuSections(workspace.kind, filter, archived)}
            onAction={(key) => {
              const [kind, value] = String(key).split(/:(.*)/s);
              if (kind === 'show') {
                setFilters({ ...filters, [workspace.id]: value as ThreadTypeFilter });
                setOpen({ ...open, [workspace.id]: true });
                return;
              }
              setWorkspaceId(workspace.id);
              if (kind === 'place' && value) navigate(value);
              else if (value === 'thread') navigate('/new');
              else if (value === 'task' || value === 'goal') {
                onStart({
                  kind: value,
                  workspaceId: workspace.id,
                  workspaceName: workspace.name,
                });
              }
            }}
          />
        </div>
        <StartWorkNotices workspaceId={workspace.id} />
        {expanded ? (
          <div id={bodyId}>
            <WorkspaceThreadTree
              workspaceId={workspace.id}
              workspaceName={workspace.name}
              filter={filter}
            />
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-2 pt-3">
      {activeWorkspaces.map(renderGroup)}
      {archivedWorkspaces.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-t border-separator/60 pt-2">
          <ActionButton
            isQuiet
            size="sm"
            aria-expanded={showArchived}
            aria-controls={showArchived ? 'archived-workspace-groups' : undefined}
            className="w-full justify-start gap-1 px-3 text-xs font-bold text-fg-muted"
            onPress={() => setArchivedOpen(!showArchived)}
          >
            <span className="min-w-0 truncate">{`Archived Workspaces (${archivedWorkspaces.length})`}</span>
            <Icon name={showArchived ? 'chevron-down' : 'chevron-right'} size="sm" />
          </ActionButton>
          {showArchived ? (
            <div id="archived-workspace-groups" className="flex flex-col gap-2">
              {archivedWorkspaces.map(renderGroup)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function AccountRow({ go, name }: { go: (path: string) => void; name: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1 border-t border-separator pt-2">
      <div className="min-w-0 flex-1">
        <Menu
          label="Account"
          trigger={
            <>
              <span aria-hidden className="contents">
                <Avatar hue="you" initials={Array.from(name)[0] ?? 'A'} name={name} size="sm" />
              </span>
              <span className="min-w-0 flex-1 truncate text-left text-sm font-medium">{name}</span>
              <Icon name="chevron-down" size="sm" className="text-fg-muted" />
            </>
          }
          items={[
            { id: '/settings/account', label: 'Profile' },
            { id: '/settings/appearance', label: 'Appearance' },
          ]}
          onAction={(key) => go(String(key))}
        />
      </div>
      <ActionButton
        isQuiet
        aria-label="Settings"
        title="Settings"
        className="shrink-0"
        onPress={() => go('/settings/account')}
      >
        <Icon name="settings" />
      </ActionButton>
    </div>
  );
}

/** Optional overlay-drawer close control used by the narrow App shell. */
export interface SidebarProps {
  /** When set (the phone drawer), the sidebar shows an explicit Close control. */
  onClose?: () => void;
}

/**
 * Left sidebar (DESIGN.md §3.1), 240px. The phone drawer holds the same content.
 *
 * Top: Home, Search and New above Needs you, Personal Assistant, Artifacts,
 * Knowledge and Automations. The list scrolls above the account and Settings.
 * Settings pages swap the list for the settings sections.
 */
export function Sidebar({ onClose }: SidebarProps = {}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const summaries = useWorkspaceSummaries();
  const workspaceId = useCurrentWorkspaceId();
  const setWorkspaceId = useWorkspaceStore((state) => state.setCurrentWorkspaceId);
  const workspace =
    summaries.data?.find((candidate) => candidate.workspace.id === workspaceId)?.workspace ?? null;
  const discovery = useWorkspaces();
  // Resolve the first group before placing targets below it. A failed refresh keeps the admitted list.
  const settingsReady = !discovery.isPending && (summaries.isSuccess || discovery.isError);
  const workspaceChoices = (summaries.data ?? []).filter(workspaceBelongsToCaller);
  const inSettings = pathname === '/workspace' || pathname.startsWith('/settings');
  const identity = useAccountIdentity();
  const caller = identity.isSuccess && identity.fetchStatus === 'idle' ? identity.data : undefined;
  // The implicit local human administers this deployment without a server credential.
  const { current: credentials } = useAccountCredentials(
    inSettings && !!caller && caller.kind !== 'local'
  );
  const showAdministration = caller?.kind === 'local' || credentials?.canManageServerCredentials;
  // Needs you spans every member Workspace, so its badge counts the same Workspaces.
  const memberWorkspaces = useMemberWorkspaces();
  const needsYouCount = useHumanAttentionCount(
    inSettings ? [] : (memberWorkspaces ?? []).map((item) => item.id)
  );
  const [start, setStart] = useState<StartRequest | null>(null);
  // A Workspace change drops an open New Task or New Goal, and its late result opens nothing.
  if (start && start.workspaceId !== workspaceId) setStart(null);
  const go = (path: string) => navigate(path);
  const persistent = !onClose;
  const search = useSearchPalette();

  // ⌃N / ⌘N opens New on the desktop shell. Browsers keep the key for a new window in a
  // normal tab, so it works where the page receives it (an installed app window).
  useEffect(() => {
    if (!persistent) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      navigate('/new');
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, persistent]);

  const createWorkspace = (
    <NavRow
      icon="add"
      label="New workspace"
      active={pathname === '/settings/workspaces/new'}
      onPress={() => go('/settings/workspaces/new')}
    />
  );
  const top = ['artifacts', 'knowledge', 'automations']
    .map((id) => surfacesInGroup('primary').find((surface) => surface.id === id))
    .filter((surface): surface is Surface => Boolean(surface));

  const navigation = (
    <RouterProvider navigate={(path, options) => navigate(path, options)} useHref={useHref}>
      <nav
        className="flex h-full w-[240px] shrink-0 flex-col gap-0.5 border-r border-separator bg-sunken p-3"
        aria-label={inSettings ? 'Settings sections' : 'Primary workspace navigation'}
      >
        <div className="mb-2 flex min-w-0 shrink-0 items-center gap-1">
          <Link
            to="/"
            title="OpenKit home"
            className="mr-auto flex min-h-control-md min-w-0 items-center rounded-ok focus-visible:outline-2 focus-visible:outline-focus"
          >
            <BrandMark />
          </Link>
          {!inSettings ? (
            <>
              <ActionButton
                isQuiet
                aria-label="Search"
                title={`Search (${searchShortcutLabel()})`}
                onPress={search.open}
              >
                <Icon name="search" />
              </ActionButton>
              <ActionButton
                isQuiet
                aria-label="New"
                title={`New (${newShortcutLabel()})`}
                onPress={() => go('/new')}
              >
                <Icon name="add" />
              </ActionButton>
            </>
          ) : null}
          {onClose ? (
            <ActionButton
              isQuiet
              aria-label="Close navigation"
              title="Close navigation"
              className="shrink-0"
              onPress={onClose}
            >
              <Icon name="close" />
            </ActionButton>
          ) : null}
        </div>
        {inSettings ? (
          <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto *:shrink-0">
            <NavRow icon="chevron-right" label="Back to app" onPress={() => go('/')} />
            <div className="my-2">
              <Menu
                fill
                label={
                  workspace
                    ? workspace.status === 'archived'
                      ? `${workspace.name} (archived)`
                      : workspace.name
                    : 'Select workspace'
                }
                selectedKey={workspaceId}
                items={workspaceChoices.map(({ workspace: { id, name, status } }) => ({
                  id,
                  label:
                    workspaceOfferText(name, id) + (status === 'archived' ? ' (archived)' : ''),
                }))}
                onAction={(key) => setWorkspaceId(String(key))}
              />
            </div>
            {createWorkspace}
            {workspace || workspaceChoices.length > 0 ? (
              <NavSection
                group="settings-workspace"
                heading="Workspace"
                pathname={pathname}
                go={go}
              />
            ) : null}
            {settingsReady ? (
              <NavSection group="settings-user" heading="User" pathname={pathname} go={go} />
            ) : null}
            {settingsReady && showAdministration ? (
              <>
                <NavSection group="settings-server" heading="Server" pathname={pathname} go={go} />
                <NavSection
                  group="settings-admin"
                  heading="Administration"
                  pathname={pathname}
                  go={go}
                />
              </>
            ) : null}
          </div>
        ) : (
          <>
            <NavRow
              icon="home"
              label="Needs you"
              active={pathname === '/needs-you' || pathname.startsWith('/needs-you/')}
              trailing={
                needsYouCount.incomplete || !memberWorkspaces ? (
                  <span className="text-xs text-fg-muted">Incomplete</span>
                ) : (
                  <CountBadge count={needsYouCount.count} label="need you" tone="notice" />
                )
              }
              onPress={() => go('/needs-you')}
            />
            <NavRow
              icon="chat"
              label="Personal Assistant"
              active={pathname === '/assistant'}
              onPress={() => go('/assistant')}
            />
            {top.map((surface) => (
              <NavRow
                key={surface.id}
                icon={surface.icon}
                label={surface.title}
                active={isActive(surface, pathname)}
                onPress={() => go(surface.path)}
              />
            ))}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {memberWorkspaces?.length === 0 ? (
                createWorkspace
              ) : (
                <WorkspaceGroups onStart={setStart} />
              )}
            </div>
          </>
        )}
        {/* Settings lists Account and Appearance itself, so its sidebar has no account row. */}
        {inSettings ? null : (
          <div className="shrink-0 pt-2">
            <AccountRow go={go} name={caller?.name || 'Account'} />
          </div>
        )}
        {start?.kind === 'task' ? (
          <NewTaskDialog
            key={`task:${start.workspaceId}`}
            workspaceId={start.workspaceId}
            workspaceLabel={start.workspaceName}
            opener={{ open: true, onOpenChange: (next) => (next ? undefined : setStart(null)) }}
          />
        ) : null}
        {start?.kind === 'goal' ? (
          <NewGoalDialog
            key={`goal:${start.workspaceId}`}
            workspaceId={start.workspaceId}
            opener={{ open: true, onOpenChange: (next) => (next ? undefined : setStart(null)) }}
          />
        ) : null}
      </nav>
    </RouterProvider>
  );
  // The phone drawer covers Work and can itself open a second dialog.
  return onClose ? <DialogDepth value={1}>{navigation}</DialogDepth> : navigation;
}
