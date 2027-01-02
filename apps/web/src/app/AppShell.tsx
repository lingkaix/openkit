import { useEffect, useRef, useState } from 'react';
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ActionButton, ToastProvider } from '../primitives';
import { AppUpdatePrompt } from '../pwa/AppUpdatePrompt';
import { useCurrentWorkspaceId, useWorkspaceSummaries } from '../screens/chat/data';
import { TimelineToasts } from '../screens/chat/timeline/TimelineToasts';
import {
  ReopenWorkspaceDialog,
  useCanManageWorkspaceLifecycle,
} from '../screens/settings/GeneralSettingsScreen';
import { EarlierChanges } from './ChangeStatus';
import { useConnection, useCoreClient } from './core-client';
import { DisconnectedBanner } from './DisconnectedBanner';
import { usePersistentNavigation } from './persistent-nav';
import { Sidebar } from './Sidebar';
import { SearchPaletteProvider } from './search/SearchPalette';
import { useSentChanges } from './sent-change';
import { useThreadActivityAt } from './thread-activity';

export { usePersistentNavigation } from './persistent-nav';

const WORKSPACE_SCOPED_PREFIXES = [
  '/new',
  '/search',
  '/knowledge',
  '/artifacts',
  '/automations',
  '/workspace',
  '/settings/general',
  '/settings/vault',
  '/settings/usage',
  '/settings/diagnostics',
] as const;

function routeWorkspaceId(pathname: string, selectedWorkspaceId: string | null): string | null {
  const direct = /^\/(?:w|chat|tasks|goals)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (direct?.[1]) {
    try {
      return decodeURIComponent(direct[1]);
    } catch {
      return direct[1];
    }
  }
  const workspaceScoped = WORKSPACE_SCOPED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  return workspaceScoped ? selectedWorkspaceId : null;
}

/** Shows read-only archived state and Reopen for authorized owners and administrators across Workspace surfaces. */
function ArchivedWorkspaceBanner() {
  const { pathname } = useLocation();
  const selectedWorkspaceId = useCurrentWorkspaceId();
  const summaries = useWorkspaceSummaries();
  const { failed: disconnected } = useConnection();
  const activeWorkspaceId = routeWorkspaceId(pathname, selectedWorkspaceId);
  const summary = activeWorkspaceId
    ? (summaries.data?.find((item) => item.workspace.id === activeWorkspaceId) ?? null)
    : null;
  const archived = summary?.workspace.status === 'archived';
  const canManage = useCanManageWorkspaceLifecycle(archived ? summary : null);
  const changes = useSentChanges(useCoreClient());
  const reopening =
    activeWorkspaceId && pathname !== '/settings/general' && pathname !== '/workspace' ? (
      <EarlierChanges
        changes={changes}
        home={(state) =>
          state.operation === 'workspace.unarchive' && state.reference === activeWorkspaceId
        }
      />
    ) : null;
  if (!summary || !archived) return reopening;
  const deletionPending = Boolean(
    (summary.workspace as typeof summary.workspace & { deletionPending?: boolean }).deletionPending
  );
  return (
    <section
      aria-label="Archived Workspace"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-separator bg-sunken px-4 py-2 text-xs text-fg"
    >
      <span>
        <span className="font-bold text-fg-strong">{summary.workspace.name}</span> is archived, read
        only.
      </span>
      {canManage && !deletionPending ? (
        <ReopenWorkspaceDialog
          key={`banner-reopen:${summary.workspace.id}`}
          disconnected={disconnected}
          triggerLabel="Reopen"
          workspace={summary.workspace}
        />
      ) : null}
      {reopening}
    </section>
  );
}

/** Phone sections. Needs you is a direct destination; More keeps the full navigation. */
function PhoneNav({ drawerOpen, onMore }: { drawerOpen: boolean; onMore: () => void }) {
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const thread = useThreadActivityAt(pathname, state);
  const items: { label: string; path: string; active: boolean }[] = [
    {
      label: 'Needs you',
      path: '/needs-you',
      active: pathname === '/' || pathname === '/needs-you',
    },
    {
      label: 'Assistant',
      path: '/assistant',
      active: pathname === '/assistant' || pathname === '/new' || thread === 'chat',
    },
    {
      label: 'Knowledge',
      path: '/knowledge',
      active: pathname === '/knowledge' || pathname.startsWith('/knowledge/'),
    },
    {
      label: 'Artifacts',
      path: '/artifacts',
      active: pathname === '/artifacts' || pathname.startsWith('/artifacts/'),
    },
  ];
  return (
    <nav aria-label="Sections" className="flex shrink-0 border-t border-separator bg-canvas">
      {items.map((item) => (
        <ActionButton
          key={item.label}
          isQuiet
          className="min-h-12 min-w-0 flex-1 whitespace-nowrap px-0.5 text-center text-xs"
          aria-current={item.active ? 'page' : undefined}
          onPress={() => navigate(item.path)}
        >
          {item.label}
        </ActionButton>
      ))}
      <ActionButton
        isQuiet
        className="min-h-12 min-w-0 flex-1 whitespace-nowrap px-0.5 text-center text-xs"
        aria-expanded={drawerOpen}
        onPress={onMore}
      >
        More
      </ActionButton>
    </nav>
  );
}

/**
 * App shell (DESIGN.md §3): two persistent regions plus one optional auxiliary.
 *
 * Left sidebar (240px) · centered main column (the routed surface). The optional
 * auxiliary rail is never a required region and never a decorative empty strip
 * (§3.3, Principle 8), so a surface that has an index renders its own rail (e.g.
 * the chat thread's artifacts rail) rather than the shell reserving dead space.
 * The document theme scopes the whole shell so every semantic utility retints
 * at once (§4.6). The shell has no minimum viewport: a phone uses the full
 * width, and wide content scrolls inside its own region. Safe-area insets pad
 * the shell. Below 800px the sidebar is gone. Five buttons sit on the bottom:
 * Needs you, Assistant, Knowledge, Artifacts, and More. Each label stays on one line
 * so a 390px bar cannot break a word. More opens the drawer, which holds the same
 * content as the desktop sidebar (DESIGN.md §3.1). The bar
 * hides while a composer field is focused.
 * The global disconnected banner sits above the work area (§9.12). Search is the
 * Search button beside the wordmark and ⌃K / ⌘K anywhere (DESIGN.md §3.1), never a pinned main-view strip.
 */
export function AppShell() {
  const persistentNav = usePersistentNavigation();
  const { key: locationKey } = useLocation();
  const previousLocationKey = useRef(locationKey);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);

  useEffect(() => {
    if (persistentNav) setDrawerOpen(false);
  }, [persistentNav]);

  // Search hits and Workspace switches navigate outside the sidebar rows; location.key closes those destinations, including same-path pushes.
  useEffect(() => {
    if (previousLocationKey.current === locationKey) return;
    previousLocationKey.current = locationKey;
    setDrawerOpen(false);
  }, [locationKey]);

  useEffect(() => {
    if (persistentNav) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    const pointers = new Set<number>();
    let frame = 0;
    const sync = () => {
      if (!pointers.size) setComposerFocused(document.activeElement instanceof HTMLTextAreaElement);
    };
    // A blur during a press must not move the target before the browser dispatches the click.
    const finish = (event: PointerEvent) => {
      if (!pointers.delete(event.pointerId) || pointers.size) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    const capture = { capture: true, signal };
    document.addEventListener('pointerdown', (event) => pointers.add(event.pointerId), capture);
    document.addEventListener('pointerup', finish, capture);
    document.addEventListener('pointercancel', finish, capture);
    document.addEventListener('focusin', sync, capture);
    document.addEventListener('focusout', sync, capture);
    window.addEventListener('blur', () => pointers.clear(), { signal });
    window.addEventListener('focus', sync, { signal });
    sync();
    return () => {
      listeners.abort();
      cancelAnimationFrame(frame);
    };
  }, [persistentNav]);

  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    const frame = shell.current;
    if (!frame || !viewport || !composerFocused || persistentNav) return;
    // Some phone keyboards resize only the visual viewport.
    const resizeShell = () => {
      frame.style.height = viewport.scale === 1 ? `${viewport.height}px` : '';
    };
    resizeShell();
    viewport.addEventListener('resize', resizeShell);
    return () => {
      viewport.removeEventListener('resize', resizeShell);
      frame.style.height = '';
    };
  }, [composerFocused, persistentNav]);

  const sidebar = persistentNav ? <Sidebar /> : <Sidebar onClose={() => setDrawerOpen(false)} />;

  return (
    <SearchPaletteProvider>
      <div ref={shell} className="ok-safe-shell flex h-dvh min-h-0 min-w-0 bg-canvas text-fg">
        {persistentNav ? sidebar : null}
        {!persistentNav ? (
          <ModalOverlay
            isDismissable
            isOpen={drawerOpen}
            onOpenChange={setDrawerOpen}
            className="fixed inset-0 z-50 flex justify-start bg-fg/40"
          >
            <Modal className="h-full outline-none">
              <Dialog aria-label="More" className="flex h-full outline-none">
                {sidebar}
              </Dialog>
            </Modal>
          </ModalOverlay>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <AppUpdatePrompt />
          <DisconnectedBanner />
          <ArchivedWorkspaceBanner />
          <main
            aria-label="Workspace"
            className="min-h-0 flex-1 overflow-y-auto has-[[data-thread-view]]:overflow-clip"
          >
            <Outlet />
          </main>
          {!persistentNav && !composerFocused ? (
            <PhoneNav drawerOpen={drawerOpen} onMore={() => setDrawerOpen(true)} />
          ) : null}
        </div>
        <ToastProvider />
        <TimelineToasts />
      </div>
    </SearchPaletteProvider>
  );
}
