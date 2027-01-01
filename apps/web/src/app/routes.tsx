import type { ReactNode } from 'react';
import { useLayoutEffect, useRef } from 'react';
import {
  type Location,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
} from 'react-router-dom';
import { EmptyState, Page, PageHeader } from '../primitives';
import {
  AccountBoundary,
  AccountScreen,
  McpAuthorizationRoute,
  WorkspaceInvitationRoute,
} from '../screens/account';
import { useAccountVisit } from '../screens/account/AccountScope';
import { ArtifactsScreen } from '../screens/artifacts';
import { AutomationsScreen } from '../screens/automations';
import { ChatStarter } from '../screens/chat';
import { Issue791FixtureScreen } from '../screens/chat/timeline/Issue791FixtureScreen';
import { SteerFixtureScreen } from '../screens/chat/timeline/SteerFixtureScreen';
import { TimelineFixtureScreen } from '../screens/chat/timeline/TimelineFixtureScreen';
import { DecisionScreen } from '../screens/decision';
import { GenerativeScreen } from '../screens/generative';
import { ArtifactReviewScreen } from '../screens/goal';
import { MaterialScreen } from '../screens/material';
import { RecoveryScreen } from '../screens/operations';
import { PortabilityScreen } from '../screens/portability';
import { RunStartScreen } from '../screens/run';
import { SearchScreen } from '../screens/search/SearchScreen';
import {
  AccessTokensScreen,
  AdministrationScreen,
  AiInterfaceScreen,
  AppearanceScreen,
  AppUpdateScreen,
  ConfigurationScreen,
  DataRootBackupScreen,
  DiagnosticsScreen,
  DisableUserScreen,
  GeneralSettingsScreen,
  HostsScreen,
  MyAdminAccessScreen,
  MyChannelsScreen,
  OutsideSystemsScreen,
  ServerAuditScreen,
  ServerOperationsScreen,
  SharedMcpScreen,
  UsageScreen,
  VaultAdminScreen,
  VaultScreen,
  WorkspaceAccessRecoveryScreen,
  WorkspaceRestoreScreen,
} from '../screens/settings';
import {
  AgentsScreen,
  ArchivedThreadsScreen,
  CatalogScreen,
  FirstRunScreen,
  KnowledgeScreen,
  NewWorkspaceScreen,
  OverviewScreen,
} from '../screens/workspace';
import { WorkspaceChangesScreen } from '../screens/workspace-sync';
import { AppShell } from './AppShell';
import { AssistantHome } from './AssistantHome';
import { AssistantRoute } from './AssistantRoute';
import { isSurfaceLive } from './flags';
import { SURFACES, type Surface } from './surfaces';
import { ThreadRoute } from './ThreadRoute';
import { useDocumentTheme } from './theme-store';
import { WorkScreen } from './WorkScreen';

function NotFound() {
  return (
    <Page>
      <PageHeader title="Not found" />
      <EmptyState
        icon="search"
        title="This page doesn't exist"
        hint="Check the address, or head back to Needs you."
      />
    </Page>
  );
}

/**
 * Every surface catalog id must have a concrete screen. The catalog and this
 * map are the dual of each other — a missing entry is a program bug, not a
 * placeholder (WP-10 dead-asset sweep). Exported for the catalog-coverage test.
 */
export const SURFACE_ELEMENTS: Record<string, ReactNode> = {
  administration: <AdministrationScreen />,
  diagnostics: <DiagnosticsScreen />,
  account: <AccountHome />,
  appearance: <AppearanceScreen />,
  configuration: <ConfigurationScreen />,
  'app-update': <AppUpdateScreen />,
  settings: <GeneralSettingsScreen />,
  'ai-interface': <AiInterfaceScreen />,
  'my-admin-access': <MyAdminAccessScreen />,
  'access-tokens': <AccessTokensScreen />,
  'server-audit': <ServerAuditScreen />,
  'server-operations': <ServerOperationsScreen />,
  hosts: <HostsScreen />,
  'data-root-backup': <DataRootBackupScreen />,
  'shared-mcp': <SharedMcpScreen />,
  'outside-systems': <OutsideSystemsScreen />,
  'vault-admin': <VaultAdminScreen />,
  'workspace-access-recovery': <WorkspaceAccessRecoveryScreen />,
  'workspace-restore': <WorkspaceRestoreScreen />,
  'disable-user': <DisableUserScreen />,
  assistant: <AssistantRoute />,
  new: <ChatStarter />,
  search: <SearchScreen />,
  thread: <ThreadRoute />,
  'run-environment': <RunStartScreen />,
  'permission-decision': <DecisionScreen />,
  'artifact-review': <ArtifactReviewScreen />,
  material: <MaterialScreen />,
  'needs-you': <OverviewScreen />,
  agents: <AgentsScreen />,
  catalog: <CatalogScreen />,
  knowledge: <KnowledgeScreen />,
  artifacts: <ArtifactsScreen />,
  'first-run': <FirstRunScreen />,
  'new-workspace': <NewWorkspaceScreen />,
  'archived-threads': <ArchivedThreadsScreen />,
  automations: <AutomationsScreen />,
  'workspace-changes': <WorkspaceChangesScreen />,
  portability: <PortabilityScreen />,
  recovery: <RecoveryScreen />,
  channels: <MyChannelsScreen />,
  vault: <VaultScreen />,
  usage: <UsageScreen />,
  generative: <GenerativeScreen />,
};

/** A retired address replaces only the path. */
function movedAddress(pathname: string, { search, hash }: Location) {
  return { pathname, search, hash };
}

/**
 * Host shared by a retired address and its catalog screen.
 *
 * Necessity: each path is its own route, and a second screen detaches a field already in use.
 * Ablation: `<Navigate>` paints an empty frame, then mounts that second screen.
 */
function AliasedScreen({ to, children }: { to?: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  useLayoutEffect(() => {
    if (to && location.pathname !== to) navigate(movedAddress(to, location), { replace: true });
  }, [navigate, location, to]);
  return children;
}

function AccountHome() {
  const { key, state } = useLocation();
  const section = SURFACES.find((surface) => surface.path === state?.movedFrom)?.accountSection;
  return (
    <AccountScreen
      key={key}
      initialSection={section}
      accessTokens={SURFACE_ELEMENTS['access-tokens']}
      adminAccess={SURFACE_ELEMENTS['my-admin-access']}
      vault={SURFACE_ELEMENTS.vault}
      vaultAdmin={SURFACE_ELEMENTS['vault-admin']}
    />
  );
}

function MovedTo({ to, from }: { to: string; from: string }) {
  const location = useLocation();
  return <Navigate to={movedAddress(to, location)} replace state={{ movedFrom: from }} />;
}

/**
 * The concrete element for a cataloged surface.
 */
function elementFor(surface: Surface) {
  const content = SURFACE_ELEMENTS[surface.id];
  if (!content) {
    throw new Error(`No screen registered for surface "${surface.id}" (board ${surface.board}).`);
  }
  if (surface.accountSection) return <MovedTo to="/settings/account" from={surface.path} />;
  if (surface.id === 'settings' || surface.id === 'ai-interface') {
    return <AliasedScreen>{content}</AliasedScreen>;
  }
  return content;
}

/**
 * Route tree (DESIGN.md §3, §11). Every board frame resolves to a route under the
 * app shell; the catalog is the single source so navigation and routing never
 * drift. Wide content scrolls within the main region, never the body.
 */
export function AppRoutes() {
  useDocumentTheme();
  const location = useLocation();
  const { pathname, search } = location;
  const action = useNavigationType();
  const visit = useAccountVisit();
  // History survives a sign-in and even a reload. Only this visit can supply transient state.
  const native = window.history.state;
  const stored = (native?.key ?? 'default') === location.key && native?.usr != null;
  const history = useRef({
    visit,
    key: location.key,
    entries: new Set(stored ? [] : [location.key]),
  });
  const current = history.current;
  const created = current.visit === visit && current.key !== location.key && action !== 'POP';
  const clean = location.state == null && !stored;
  const owned = created || clean || (current.visit === visit && current.entries.has(location.key));
  useLayoutEffect(() => {
    if (current.visit !== visit) current.entries.clear();
    if (created || clean) current.entries.add(location.key);
    current.visit = visit;
    current.key = location.key;
  }, [clean, created, current, visit, location.key]);
  // Replace the entry before mounting readers, including timeline readers of native history.
  if (!owned)
    return <Navigate replace to={{ pathname, search, hash: location.hash }} state={null} />;
  if (pathname === '/oauth/authorize') return <McpAuthorizationRoute />;
  if (pathname === '/invite/workspace') return <WorkspaceInvitationRoute />;
  const registration = pathname === '/' && new URLSearchParams(search).get('register') === '1';
  return (
    <AccountBoundary registration={registration}>
      <Routes>
        {import.meta.env.DEV ? (
          <Route path="/__timeline-fixture" element={<TimelineFixtureScreen />} />
        ) : null}
        {import.meta.env.DEV ? (
          <Route path="/__steer-fixture" element={<SteerFixtureScreen />} />
        ) : null}
        {import.meta.env.DEV ? (
          <Route path="/__issue-791-fixture" element={<Issue791FixtureScreen />} />
        ) : null}
        <Route element={<AppShell />}>
          <Route element={<AssistantHome />}>
            <Route path="/" />
            <Route path="/needs-you" />
          </Route>
          <Route path="/work" element={<WorkScreen />} />
          {SURFACES.filter((surface) => isSurfaceLive(surface) && surface.id !== 'needs-you').map(
            (surface) => (
              <Route key={surface.id} path={surface.path} element={elementFor(surface)} />
            )
          )}
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/settings" element={<MovedTo to="/settings/account" from="/settings" />} />
          <Route path="/settings/appearance/components" element={SURFACE_ELEMENTS.appearance} />
          <Route
            path="/settings/debug"
            element={<MovedTo to="/settings/diagnostics" from="/settings/debug" />}
          />
          <Route
            path="/settings/ai-interface"
            element={
              <AliasedScreen to="/settings/gateway">
                {SURFACE_ELEMENTS['ai-interface']}
              </AliasedScreen>
            }
          />
          <Route
            path="/workspace"
            element={
              <AliasedScreen to="/settings/general">{SURFACE_ELEMENTS.settings}</AliasedScreen>
            }
          />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </AccountBoundary>
  );
}
