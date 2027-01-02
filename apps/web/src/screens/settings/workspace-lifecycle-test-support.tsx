import type { CoreClient, WorkspaceRecord } from '@openkit/core-client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { accountAdmissionKey } from '../account/session';
import { GeneralSettingsScreen } from './GeneralSettingsScreen';

export const TIMESTAMP = '2026-07-21T12:00:00.000Z';
export const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
export const OTHER_WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e1';
export const OWNER_ID = 'usr_00000000-0000-7000-8000-000000000001';
export const RECOVERY_BACKUP_ID = 'wsbak_00000000-0000-7000-8000-000000000001';
export const EARLIER_BACKUP_NEW = 'wsbak_00000000-0000-7000-8000-000000000003';
export const EARLIER_BACKUP_OLD = 'wsbak_00000000-0000-7000-8000-000000000002';
export const REQUEST_ID = '00000000-0000-4000-8000-000000000001';

export const WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'Market research',
  kind: 'general' as const,
  status: 'active' as const,
  counts: { threadCount: 2, artifactCount: 0, knowledgeEntryCount: 3 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
export const OTHER_WORKSPACE: WorkspaceRecord = {
  ...WORKSPACE,
  id: OTHER_WORKSPACE_ID,
  name: 'Operations research',
};

export const META = {
  protocolVersion: '0.4.0',
  capabilities: ['core.questions', 'core.artifacts'],
  eventFamilies: [],
};

export function workspaceSummary(workspace: WorkspaceRecord = WORKSPACE, registryRevision = 3) {
  return {
    membershipStatus: 'active' as const,
    accessCause: 'membership' as const,
    workspace,
    isOwner: true,
    membershipRevision: 1,
    ownerUserId: OWNER_ID,
    registryRevision,
  };
}

export function deletionState(requestId: string, phase: 'cleaned' | 'blocked' = 'cleaned') {
  return {
    workspaceId: WORKSPACE_ID,
    requestId,
    recoveryBackupId: phase === 'cleaned' ? RECOVERY_BACKUP_ID : null,
    closureId: phase === 'cleaned' ? 'closure-1' : null,
    retainedStaging: false,
    status: phase === 'cleaned' ? ('deleted' as const) : ('active' as const),
    phase,
  };
}

export function makeClient(operations: Record<string, unknown> = {}): CoreClient {
  return {
    core: { meta: vi.fn().mockResolvedValue(META) },
    app: {},
    auth: { email: { signUp: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), getSession: vi.fn() } },
    capabilities: {
      refresh: vi.fn(),
      snapshot: vi.fn().mockReturnValue(META),
      supports: vi.fn().mockReturnValue(true),
      require: vi.fn(),
    },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [workspaceSummary()] }),
      'workspace.read': vi.fn().mockResolvedValue(WORKSPACE),
      'workspace.update': vi.fn().mockResolvedValue(WORKSPACE),
      'workspace.delete': vi.fn(),
      ...operations,
    },
  } as unknown as CoreClient;
}

export function renderSettings(
  client: CoreClient,
  options?: { readonly admitted?: readonly ReturnType<typeof workspaceSummary>[] }
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (options?.admitted) {
    queryClient.setQueryData(accountAdmissionKey, { items: options.admitted });
    // The signed-in app keeps reading this list for as long as it is open.
    new QueryObserver(queryClient, {
      queryKey: accountAdmissionKey,
      queryFn: () => client.operations['workspace.list']({}),
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => {});
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/general']}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const view = render(<GeneralSettingsScreen />, { wrapper });
  return {
    queryClient,
    container: view.container,
    remountInSameSession: view.remountInSameSession,
  };
}
