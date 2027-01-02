import {
  ApiCallError,
  type CoreClient,
  ProtocolValidationError,
  parseWorkspaceSharingError,
} from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { DisconnectedBanner } from '../../app/DisconnectedBanner';
import {
  readNotifyOnCompletion,
  useNotifyOnCompletion,
  writeNotifyOnCompletion,
} from '../../app/notification-prefs';
import { AppRoutes } from '../../app/routes';
import { sentChanges } from '../../app/sent-change';
import { useThemeStore } from '../../app/theme-store';
import { Composer } from '../../primitives';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { claimCrossTabToast } from '../chat/timeline/toast-broadcast';
import { useWorkspaceStore } from '../workspace-store';
import { AccountScope, type AccountVisit, useAccountVisit } from './AccountScope';
import { useMyWorkspaceInvitations } from './data';
import { AccountBoundary } from './SignInScreen';
import { useAccountAdmission, useAccountMutation } from './session';

const EMAIL = 'account-input@example.test';
const PASSWORD = 'account-password-exact';
const RESPONSE_EMAIL = 'response-user@example.test';
const RESPONSE_TOKEN = 'auth-response-token-exact';
const AUTH_REQUIRED = () =>
  new ApiCallError(401, 'Authentication required.', {
    code: 'core.auth.unauthenticated',
  });
const PRODUCT_WORKSPACES = {
  items: [
    {
      isOwner: true,
      membershipRevision: 1,
      membershipStatus: 'active' as const,
      accessCause: 'membership' as const,
      ownerUserId: 'usr_00000000-0000-7108-840f-833c46c69722',
      registryRevision: 1,
      workspace: {
        counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 0 },
        createdAt: '2026-08-04T00:00:00.000Z',
        id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        kind: 'general' as const,
        name: 'Authorized Workspace',
        status: 'active' as const,
        updatedAt: '2026-08-04T00:00:00.000Z',
      },
    },
  ],
};
const OWNER_WORKSPACES = {
  items: [
    { ...PRODUCT_WORKSPACES.items[0], registryRevision: 9 },
    {
      ...PRODUCT_WORKSPACES.items[0],
      registryRevision: 4,
      workspace: {
        ...PRODUCT_WORKSPACES.items[0].workspace,
        id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
        name: 'Other Authorized Workspace',
      },
    },
  ],
};
const NON_OWNER_WORKSPACES = {
  items: [
    {
      ...OWNER_WORKSPACES.items[0],
      isOwner: false,
      membershipRevision: 17,
    },
    {
      ...OWNER_WORKSPACES.items[1],
      isOwner: false,
      membershipRevision: 19,
    },
  ],
};
const MEMBER_CREATED_AT = '2026-08-01T00:00:00.000Z';
const MEMBER_UPDATED_AT = '2026-08-04T00:00:00.000Z';
const OWNER_MEMBER = {
  createdAt: MEMBER_CREATED_AT,
  isOwner: true,
  invitationId: null,
  joinedAt: MEMBER_CREATED_AT,
  removedAt: null,
  revision: 7,
  status: 'active' as const,
  updatedAt: MEMBER_UPDATED_AT,
  userId: 'usr_00000000-0000-7108-840f-833c46c69722',
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
};
const EDITOR_MEMBER = {
  ...OWNER_MEMBER,
  isOwner: false,
  invitationId: 'inv_00000000-0000-7b2a-b999-6408d4c97a4b',
  revision: 11,
  userId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
};
const VIEWER_MEMBER = {
  ...OWNER_MEMBER,

  isOwner: false,
  invitationId: 'inv_00000000-0000-7958-9e91-ddbb89c5728d',
  revision: 13,
  userId: 'usr_00000000-0000-74e6-acb7-da1cb380abb8',
};
const REMOVED_MEMBER = {
  ...VIEWER_MEMBER,
  isOwner: false,
  removedAt: MEMBER_UPDATED_AT,
  revision: 15,
  status: 'removed' as const,
  userId: 'usr_00000000-0000-7426-baf1-cae1728c9fe4',
};
const INVITATION_BASE = {
  acceptedAt: null,
  createdAt: MEMBER_CREATED_AT,
  declinedAt: null,
  expiresAt: '2026-08-11T00:00:00.000Z',
  inviterUserId: 'usr_00000000-0000-7108-840f-833c46c69722',

  revokedAt: null,
  updatedAt: MEMBER_UPDATED_AT,
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
};
const PENDING_INVITATION = {
  ...INVITATION_BASE,
  effectiveStatus: 'pending' as const,
  invitationId: 'inv_00000000-0000-7112-ab59-8b98f3c7a0f6',
  inviteeUserId: 'usr_00000000-0000-7be5-be91-ebcf883846d3',
  revision: 21,
};
const EXPIRED_INVITATION = {
  ...INVITATION_BASE,
  effectiveStatus: 'expired' as const,
  expiresAt: '2026-08-03T00:00:00.000Z',
  invitationId: 'inv_00000000-0000-7200-9e49-99d12016e248',
  inviteeUserId: 'usr_00000000-0000-74c2-b2fa-49fd40fecb55',
  revision: 22,
};
const ACCEPTED_INVITATION = {
  ...INVITATION_BASE,
  acceptedAt: MEMBER_UPDATED_AT,
  effectiveStatus: 'accepted' as const,
  invitationId: 'inv_00000000-0000-73d5-8883-68984be5c068',
  inviteeUserId: 'usr_00000000-0000-75a4-8b6b-ecda2858c76b',
  revision: 23,
};
const DECLINED_INVITATION = {
  ...INVITATION_BASE,
  declinedAt: MEMBER_UPDATED_AT,
  effectiveStatus: 'declined' as const,
  invitationId: 'inv_00000000-0000-741b-be57-ac59dcb4c144',
  inviteeUserId: 'usr_00000000-0000-7c16-987e-c81761317b14',
  revision: 24,
};
const REVOKED_INVITATION = {
  ...INVITATION_BASE,
  effectiveStatus: 'revoked' as const,
  invitationId: 'inv_00000000-0000-761f-bf00-02a79479c1c7',
  inviteeUserId: 'usr_00000000-0000-7539-8975-aa5d6a2986a3',
  revision: 25,
  revokedAt: MEMBER_UPDATED_AT,
};
const OTHER_PENDING_INVITATION = {
  ...PENDING_INVITATION,
  invitationId: 'inv_00000000-0000-730b-a570-64a499d07ce1',
  inviteeUserId: 'usr_00000000-0000-774d-86e8-0c5d545a5607',
  revision: 31,
  workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
};
const JOINED_PENDING_INVITATION = {
  ...PENDING_INVITATION,
  invitationId: 'inv_00000000-0000-776b-9caf-896b92d6ba1a',
  inviteeUserId: 'usr_00000000-0000-7f3d-84cb-611d8086f626',
  revision: 41,
  workspaceId: 'ws_00000000-0000-7174-8fab-67fae8e1decb',
  workspaceName: 'Team Seven',
};
const UNKNOWN_PENDING_INVITATION = {
  ...PENDING_INVITATION,
  invitationId: 'inv_00000000-0000-7110-ac53-c7c8b09ff7a4',
  inviteeUserId: 'usr_00000000-0000-7b01-8ae8-2880c9773487',
  revision: 42,
  workspaceId: 'ws_00000000-0000-7744-93d6-d2f551c62efa',
  workspaceName: null,
};
const JOINED_WORKSPACES = {
  items: [
    {
      ...NON_OWNER_WORKSPACES.items[0],
      workspace: {
        ...PRODUCT_WORKSPACES.items[0].workspace,
        id: 'ws_00000000-0000-7174-8fab-67fae8e1decb',
        name: 'Team Seven',
      },
    },
  ],
};
const SELF_REMOVED_MEMBER = {
  ...EDITOR_MEMBER,
  isOwner: false,
  invitationId: 'inv_00000000-0000-78ae-a7e0-8c4d9c853643',
  removedAt: MEMBER_UPDATED_AT,
  revision: 18,
  status: 'removed' as const,
  userId: 'usr_00000000-0000-732c-ad36-35686dc3d29f',
};
const WORKSPACE_MEMBERS = {
  items: [OWNER_MEMBER, EDITOR_MEMBER, VIEWER_MEMBER, REMOVED_MEMBER],
};
const WORKSPACE_INVITATIONS = {
  items: [
    PENDING_INVITATION,
    EXPIRED_INVITATION,
    ACCEPTED_INVITATION,
    DECLINED_INVITATION,
    REVOKED_INVITATION,
  ],
};
const MY_INVITATIONS = {
  items: [
    PENDING_INVITATION,
    OTHER_PENDING_INVITATION,
    EXPIRED_INVITATION,
    ACCEPTED_INVITATION,
    DECLINED_INVITATION,
    REVOKED_INVITATION,
  ],
};
const AUTH_USER = {
  createdAt: '2026-08-04T00:00:00.000Z',
  email: RESPONSE_EMAIL,
  emailVerified: true,
  id: 'usr_00000000-0000-7f98-bf6c-5e0b4f463bc6',
  name: 'Response User',
  updatedAt: '2026-08-04T00:00:00.000Z',
};

/** Creates an auth failure whose structured fields expose every prohibited retained value. */
function poisonAuthFailure() {
  return new ApiCallError(422, 'Authentication failed.', {
    code: `auth.failed.${PASSWORD}`,
    details: {
      credential: { email: EMAIL, password: PASSWORD },
      response: { email: RESPONSE_EMAIL, token: RESPONSE_TOKEN },
    },
    path: ['credentials', EMAIL],
    requestId: `request-${RESPONSE_TOKEN}`,
  });
}

/** Serializes retained state, including enumerable Error fields that JSON normally drops. */
function inspectRetained(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value !== 'object' || value === null) return String(value);
  if (seen.has(value)) return '[cycle]';
  seen.add(value);
  if (value instanceof Error) {
    return inspectRetained(
      {
        name: value.name,
        message: value.message,
        cause: value.cause,
        ...Object.fromEntries(Object.entries(value)),
      },
      seen
    );
  }
  if (Array.isArray(value)) return value.map((item) => inspectRetained(item, seen)).join('|');
  return Object.entries(value)
    .map(([key, item]) => `${key}:${inspectRetained(item, seen)}`)
    .join('|');
}

/** Installs guards that fail if account state reaches logs or browser persistence. */
function guardSensitiveSinks(values: string[]) {
  const originalGetItem = Storage.prototype.getItem;
  const originalSetItem = Storage.prototype.setItem;
  const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
    this: Storage,
    key
  ) {
    if (/auth|session|credential/i.test(key)) {
      throw new Error(`Forbidden browser-owned account read: ${key}`);
    }
    return originalGetItem.call(this, key);
  });
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value
  ) {
    if (/auth|session|credential/i.test(key) || values.some((secret) => value.includes(secret))) {
      throw new Error(`Forbidden browser-owned account state: ${key}`);
    }
    return originalSetItem.call(this, key, value);
  });
  const guardLog =
    (method: string) =>
    (...args: unknown[]) => {
      const output = inspectRetained(args);
      if (values.some((secret) => output.includes(secret))) {
        throw new Error(`Forbidden credential log through console.${method}`);
      }
    };
  const consoleSpies = [
    vi.spyOn(console, 'debug').mockImplementation(guardLog('debug')),
    vi.spyOn(console, 'error').mockImplementation(guardLog('error')),
    vi.spyOn(console, 'info').mockImplementation(guardLog('info')),
    vi.spyOn(console, 'log').mockImplementation(guardLog('log')),
    vi.spyOn(console, 'warn').mockImplementation(guardLog('warn')),
  ];
  return { consoleSpies, getItem, setItem };
}

type SensitiveSinkGuards = ReturnType<typeof guardSensitiveSinks>;

/** Captures browser storage without omitting either keys or values. */
function inspectStorage(storage: Storage) {
  return Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index);
    return { key, value: key === null ? null : storage.getItem(key) };
  });
}

/** Captures rendered output while preserving the contract's live-input value exception. */
function inspectRenderedOutput() {
  const clone = document.body.cloneNode(true) as HTMLElement;
  for (const input of clone.querySelectorAll('input')) {
    input.value = '';
    input.removeAttribute('value');
  }
  return clone.innerHTML;
}

/** Captures every client retention and rendered-output surface admitted by the contract. */
function retainedAccountSurfaces(queryClient: QueryClient, guards: SensitiveSinkGuards) {
  return inspectRetained({
    dom: inspectRenderedOutput(),
    errors: screen.queryAllByRole('alert').map((item) => item.textContent),
    localStorage: inspectStorage(localStorage),
    logs: guards.consoleSpies.map((spy) => spy.mock.calls),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => ({
        data: mutation.state.data,
        error: mutation.state.error,
        variables: mutation.state.variables,
      })),
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((query) => ({ key: query.queryKey, state: query.state })),
    sessionStorage: inspectStorage(sessionStorage),
    statuses: screen.queryAllByRole('status').map((item) => item.textContent),
    themeStore: useThemeStore.getState(),
    workspaceStore: useWorkspaceStore.getState(),
  });
}

/** Proves that account admission never crosses into deployment-only client surfaces. */
function expectNoDeploymentAdmissionProbes(forbidden: ReturnType<typeof makeClient>['forbidden']) {
  expect(forbidden.admin).not.toHaveBeenCalled();
  expect(forbidden.capabilitiesRefresh).not.toHaveBeenCalled();
  expect(forbidden.diagnostics).not.toHaveBeenCalled();
  expect(forbidden.runtimeConfig).not.toHaveBeenCalled();
  expect(forbidden.setup).not.toHaveBeenCalled();
}

/** Proves that TanStack owns an observed in-flight protected read without prescribing its key. */
function expectFetchingAccountQuery(queryClient: QueryClient) {
  expect(
    queryClient
      .getQueryCache()
      .getAll()
      .some((query) => query.getObserversCount() > 0 && query.state.fetchStatus === 'fetching')
  ).toBe(true);
}

/** Proves that TanStack retains the exact settled protected-read result without prescribing its key. */
function expectSettledAccountQuery(
  queryClient: QueryClient,
  status: 'error' | 'success',
  result: unknown
) {
  expect(
    queryClient
      .getQueryCache()
      .getAll()
      .some(
        (query) =>
          query.state.fetchStatus === 'idle' &&
          query.state.status === status &&
          (status === 'success' ? query.state.data === result : query.state.error === result)
      )
  ).toBe(true);
}

/** Returns the sole TanStack mutation owner for the current account operation. */
function expectAccountMutation(queryClient: QueryClient, status: 'error' | 'pending' | 'success') {
  const mutations = queryClient.getMutationCache().getAll();
  expect(mutations).toHaveLength(1);
  expect(mutations[0]?.state.status).toBe(status);
  return mutations[0] as (typeof mutations)[number];
}

/** Proves that a settled auth mutation keeps status ownership but no forbidden request or result. */
function expectSanitizedAccountMutation(
  queryClient: QueryClient,
  status: 'error' | 'success',
  forbiddenValues: string[]
) {
  const mutation = expectAccountMutation(queryClient, status);
  const retained = inspectRetained({
    data: mutation.state.data,
    error: mutation.state.error,
    variables: mutation.state.variables,
  });
  for (const value of forbiddenValues) {
    expect(retained).not.toContain(value);
  }
}

/** Proves that any product-shell metadata read began after its protected admission read. */
function expectMetaAfterProtectedRead(
  forbidden: ReturnType<typeof makeClient>['forbidden'],
  listAuthorizedWorkspaces: ReturnType<typeof vi.fn>,
  protectedReadIndex: number,
  metaStartIndex = 0
) {
  const protectedCallOrder = listAuthorizedWorkspaces.mock.invocationCallOrder[protectedReadIndex];
  expect(protectedCallOrder).toBeDefined();
  for (const metaCallOrder of forbidden.meta.mock.invocationCallOrder.slice(metaStartIndex)) {
    expect(metaCallOrder).toBeGreaterThan(protectedCallOrder as number);
  }
}

interface ClientOverrides {
  app?: Record<string, unknown>;
  operations?: Record<string, unknown>;
  coreWorkspaces?: unknown[];
  listAuthorizedWorkspaces?: ReturnType<typeof vi.fn>;
  signIn?: ReturnType<typeof vi.fn>;
  signOut?: ReturnType<typeof vi.fn>;
  signUp?: ReturnType<typeof vi.fn>;
}

/** Builds the strict Core Client fake for the protected-read account boundary. */
function makeClient(overrides: ClientOverrides = {}) {
  const forbidden = {
    admin: vi.fn().mockRejectedValue(new Error('account admission used administrator API')),
    capabilitiesRefresh: vi
      .fn()
      .mockRejectedValue(new Error('account admission used capabilities')),
    diagnostics: vi.fn().mockRejectedValue(new Error('account admission used diagnostics')),
    meta: vi.fn().mockResolvedValue({}),
    runtimeConfig: vi.fn().mockRejectedValue(new Error('account admission used runtime config')),
    setup: vi.fn().mockRejectedValue(new Error('account admission used setup diagnostics')),
  };
  const listAuthorizedWorkspaces =
    overrides.listAuthorizedWorkspaces ?? vi.fn().mockResolvedValue(PRODUCT_WORKSPACES);
  const client = {
    app: {
      ...overrides.app,
    },
    auth: {
      email: {
        getSession: vi.fn(),
        registrationOpen: vi.fn().mockResolvedValue({ open: true }),
        signIn: overrides.signIn ?? vi.fn(),
        signOut: overrides.signOut ?? vi.fn(),
        signUp: overrides.signUp ?? vi.fn(),
      },
    },
    capabilities: {
      refresh: forbidden.capabilitiesRefresh,
      require: vi.fn(),
      snapshot: vi.fn().mockReturnValue(null),
      supports: vi.fn().mockReturnValue(false),
    },
    core: { meta: forbidden.meta },
    operations: {
      'caller.read': vi.fn().mockResolvedValue({
        userId: PRODUCT_WORKSPACES.items[0].ownerUserId,
        credential: { kind: 'local' },
      }),
      'diagnostics.app': forbidden.diagnostics,
      'diagnostics.setup': forbidden.setup,
      'config.read': forbidden.runtimeConfig,
      'config.list': forbidden.runtimeConfig,
      'vault.server-use-list': forbidden.admin,
      'audit.server-list': forbidden.admin,
      'permission.server-list': forbidden.admin,
      'user.disable': forbidden.admin,
      'workspace.access-recovery-read': forbidden.admin,
      'workspace.access-recover': forbidden.admin,
      'workspace.list': listAuthorizedWorkspaces,
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      ...overrides.operations,
    },
  } as unknown as CoreClient;
  return { client, forbidden, listAuthorizedWorkspaces };
}

interface SharingOverrides {
  authorizedWorkspaces?: { readonly items: readonly unknown[] };
  coreWorkspaces?: unknown[];
  methods?: Partial<
    Record<
      | 'listWorkspaceMembers'
      | 'listWorkspaceInvitations'
      | 'createWorkspaceInvitation'
      | 'listMyWorkspaceInvitations'
      | 'acceptWorkspaceInvitation'
      | 'declineWorkspaceInvitation'
      | 'revokeWorkspaceInvitation'
      | 'removeWorkspaceMember'
      | 'leaveWorkspace'
      | 'transferWorkspaceOwnership',
      ReturnType<typeof vi.fn>
    >
  >;
}

/** Builds the owner-management fake without inventing a second client boundary. */
function makeSharingClient(overrides: SharingOverrides = {}) {
  const methods = {
    acceptWorkspaceInvitation: vi.fn(),
    createWorkspaceInvitation: vi.fn(),
    declineWorkspaceInvitation: vi.fn(),
    leaveWorkspace: vi.fn(),
    listMyWorkspaceInvitations: vi.fn().mockResolvedValue({ items: [] }),
    listWorkspaceInvitations: vi
      .fn()
      .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
        workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0'
          ? WORKSPACE_INVITATIONS
          : { items: [] }
      ),
    listWorkspaceMembers: vi
      .fn()
      .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
        workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0'
          ? WORKSPACE_MEMBERS
          : { items: [] }
      ),
    removeWorkspaceMember: vi.fn(),
    revokeWorkspaceInvitation: vi.fn(),
    transferWorkspaceOwnership: vi.fn(),
    ...overrides.methods,
  };
  return {
    ...makeClient({
      coreWorkspaces: overrides.coreWorkspaces,
      listAuthorizedWorkspaces: vi
        .fn()
        .mockResolvedValue(overrides.authorizedWorkspaces ?? OWNER_WORKSPACES),
      operations: {
        'caller.read': vi.fn().mockResolvedValue({
          userId: OWNER_WORKSPACES.items[0].ownerUserId,
          credential: { kind: 'local' },
        }),
        'workspace.member-list': methods.listWorkspaceMembers,
        'workspace.invitation-list': methods.listWorkspaceInvitations,
        'workspace.invitation-create': methods.createWorkspaceInvitation,
        'workspace.my-invitation-list': methods.listMyWorkspaceInvitations,
        'workspace.my-invitation-accept': methods.acceptWorkspaceInvitation,
        'workspace.my-invitation-decline': methods.declineWorkspaceInvitation,
        'workspace.invitation-revoke': methods.revokeWorkspaceInvitation,
        'workspace.member-remove': methods.removeWorkspaceMember,
        'workspace.leave': methods.leaveWorkspace,
        'workspace.ownership-transfer': methods.transferWorkspaceOwnership,
      },
    }),
    methods,
  };
}

/** Renders one route with isolated TanStack state and the supplied client. */
function renderApp(path: string, client: CoreClient) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...view, queryClient };
}

/** The first invitation of the current person, as the page shows it. */
function MyFirstInvitation({ onClient }: { onClient: (client: QueryClient) => void }) {
  onClient(useQueryClient());
  const { decision, invitations } = useMyWorkspaceInvitations();
  const invitation = invitations.data?.items[0];
  if (!invitation) return null;
  return (
    <>
      <p>
        Invitation {invitation.invitationId} {invitation.inviteeUserId} {invitation.workspaceId}
      </p>
      <button
        onClick={() =>
          decision.mutate({
            expectedRevision: invitation.revision,
            invitationId: invitation.invitationId,
            operation: 'accept',
          })
        }
        type="button"
      >
        Accept
      </button>
      <output aria-label="Decision">{decision.status}</output>
    </>
  );
}

/** The account action beside it, which stays on the page. */
function ChangeAccount({ operation }: { operation: 'signIn' | 'signUp' | 'signOut' }) {
  useAccountAdmission();
  const mutation = useAccountMutation();
  const request = { operation, email: EMAIL, name: 'Account User', password: PASSWORD };
  return (
    <button onClick={() => mutation.mutate({ ...request })} type="button">
      {operation}
    </button>
  );
}

/** Returns the account form's exact live credential inputs. */
function credentialInputs() {
  return {
    email: screen.getByRole('textbox', { name: /^email$/i }) as HTMLInputElement,
    password: screen.getByLabelText(/^password$/i) as HTMLInputElement,
  };
}

/** Enters the exact request values and invokes one auth operation. */
async function submitAuth(mode: 'signIn' | 'signUp') {
  const user = userEvent.setup();
  if (mode === 'signUp' && !screen.queryByRole('textbox', { name: /^display name$/i })) {
    const switcher =
      screen.queryByRole('tab', { name: /sign up/i }) ??
      (await screen.findByRole('button', { name: /sign up/i }));
    await user.click(switcher);
  }
  if (mode === 'signUp') {
    await user.type(screen.getByRole('textbox', { name: /^display name$/i }), 'Account User');
  }
  const inputs = credentialInputs();
  await user.type(inputs.email, EMAIL);
  await user.type(inputs.password, PASSWORD);
  await user.click(
    screen.getByRole('button', { name: mode === 'signIn' ? /sign in/i : /sign up/i })
  );
  return { user, ...inputs };
}

/** The rendered account gate is the only UI admitted by typed unauthenticated state. */
function expectAccountGate() {
  expect(screen.getByRole('form', { name: /account access/i })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: /^email$/i })).toBeInTheDocument();
  expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument();
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  expect(screen.queryByRole('main', { name: 'Workspace' })).not.toBeInTheDocument();
}

/** The protected read is the only operation allowed to settle the post-auth account state. */
function expectProtectedReadPending() {
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  expect(screen.queryByRole('main', { name: 'Workspace' })).not.toBeInTheDocument();
  expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
}

/** Reaches a control with Tab alone and stops if focus cycles without finding it. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  const visited = new Set<Element | null>();
  while (document.activeElement !== target && !visited.has(document.activeElement)) {
    visited.add(document.activeElement);
    await user.tab();
  }
  expect(target).toHaveFocus();
}

/** Finds one named row action whether it is inline or behind an accessible actions surface. */
async function revealRowAction(
  user: ReturnType<typeof userEvent.setup>,
  row: HTMLElement,
  name: RegExp
) {
  const inline = within(row).queryByRole('button', { name });
  if (inline) return inline;
  const opener = within(row).getByRole('button', { name: /actions|manage|more/i });
  await user.click(opener);
  const surface = screen.queryByRole('menu') ?? screen.getByRole('dialog');
  return (
    within(surface).queryByRole('menuitem', { name }) ??
    within(surface).getByRole('button', { name })
  );
}

/** Proves one row action is absent from both inline controls and its accessible action surface. */
async function expectNoRowAction(
  user: ReturnType<typeof userEvent.setup>,
  row: HTMLElement,
  name: RegExp
) {
  expect(within(row).queryByRole('button', { name })).not.toBeInTheDocument();
  const opener = within(row).queryByRole('button', { name: /actions|manage|more/i });
  if (!opener) return;
  await user.click(opener);
  const surface = screen.queryByRole('menu') ?? screen.getByRole('dialog');
  expect(within(surface).queryByRole('menuitem', { name })).not.toBeInTheDocument();
  expect(within(surface).queryByRole('button', { name })).not.toBeInTheDocument();
  await user.keyboard('{Escape}');
}

/** Proves a settled sharing operation retains no exact invitation email on any client surface. */
function expectNoRetainedInviteEmail(
  queryClient: QueryClient,
  guards: SensitiveSinkGuards,
  liveField?: HTMLInputElement
) {
  if (liveField) expect(liveField).toHaveValue('');
  expect(retainedAccountSurfaces(queryClient, guards)).not.toContain(EMAIL);
}

/** Waits for one affected row or its explicitly named operation status to show settlement. */
async function expectScopedOperationSettlement(input: {
  regionName: string;
  rowIdentity: RegExp;
  rowState: RegExp;
  statusName: RegExp;
  statusState: RegExp;
}) {
  await waitFor(() => {
    const region = screen.queryByRole('region', { name: input.regionName });
    const row = region ? within(region).queryByRole('row', { name: input.rowIdentity }) : null;
    const status = screen.queryByRole('status', { name: input.statusName });
    expect(
      (row !== null && input.rowState.test(row.textContent ?? '')) ||
        (status !== null && input.statusState.test(status.textContent ?? ''))
    ).toBe(true);
  });
}

/** Proves the protected account cache contains exactly the expected authorized Workspace rows. */
function expectAuthorizedWorkspaceIds(queryClient: QueryClient, workspaceIds: string[]) {
  expect(
    queryClient
      .getQueryCache()
      .getAll()
      .some((query) => {
        const data = query.state.data;
        if (!data || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)) {
          return false;
        }
        const items = data.items as unknown[];
        return (
          items.every(
            (item) =>
              typeof item === 'object' &&
              item !== null &&
              'ownerUserId' in item &&
              'workspace' in item
          ) &&
          items
            .map((item) => (item as (typeof NON_OWNER_WORKSPACES.items)[number]).workspace.id)
            .join('|') === workspaceIds.join('|')
        );
      })
  ).toBe(true);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useThemeStore.setState({ theme: 'system' });
  delete document.documentElement.dataset.colorScheme;
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('protected-read account gate', () => {
  it('bootstraps from the protected read and keeps a truthful stable pending surface outside the product shell', async () => {
    const pending = deferred<typeof PRODUCT_WORKSPACES>();
    const { client, forbidden, listAuthorizedWorkspaces } = makeClient({
      listAuthorizedWorkspaces: vi.fn().mockReturnValue(pending.promise),
    });
    const { queryClient } = renderApp('/', client);

    await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(1));
    expectFetchingAccountQuery(queryClient);
    expect(screen.getByRole('status')).toHaveTextContent(/checking.*account|checking.*access/i);
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(screen.queryByRole('main', { name: 'Workspace' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Overview' })).not.toBeInTheDocument();
    expect(forbidden.meta).not.toHaveBeenCalled();
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it.each([
    ['empty', { items: [] }],
    ['populated', PRODUCT_WORKSPACES],
  ])('enters the product after a successful %s protected response', async (_case, response) => {
    const pending = deferred<typeof response>();
    const { client, forbidden, listAuthorizedWorkspaces } = makeClient({
      listAuthorizedWorkspaces: vi.fn().mockReturnValue(pending.promise),
    });
    const { queryClient } = renderApp('/', client);

    await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(1));
    expectFetchingAccountQuery(queryClient);
    expect(forbidden.meta).not.toHaveBeenCalled();
    pending.resolve(response);
    expect(await screen.findByRole('navigation')).toHaveAccessibleName(
      'Primary workspace navigation'
    );
    expect(screen.getByRole('main', { name: 'Workspace' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(1);
    expectSettledAccountQuery(queryClient, 'success', response);
    expectMetaAfterProtectedRead(forbidden, listAuthorizedWorkspaces, 0);
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it.each([
    ['status-only 401', new ApiCallError(401, 'Authentication required.')],
    [
      'unauthenticated code at the wrong status',
      new ApiCallError(403, 'Denied.', { code: 'core.auth.unauthenticated' }),
    ],
    [
      '401 with a different non-null code',
      new ApiCallError(401, 'Denied.', { code: 'core.auth.forbidden' }),
    ],
    ['network failure', new TypeError('Failed to fetch')],
    [
      'protocol failure',
      new ProtocolValidationError({
        code: 'invalid_type',
        message: 'Malformed payload.',
        path: [],
      }),
    ],
    ['other API failure', new ApiCallError(500, 'Unavailable.', { code: 'core.internal' })],
  ])('keeps %s retryable and never translates it to an account gate', async (_case, failure) => {
    const listAuthorizedWorkspaces = vi.fn().mockRejectedValue(failure);
    const { client, forbidden } = makeClient({ listAuthorizedWorkspaces });
    const { queryClient } = renderApp('/deep/protected/route', client);

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t|failed|try again/i);
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeEnabled();
    expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expectSettledAccountQuery(queryClient, 'error', failure);
    expect(forbidden.meta).not.toHaveBeenCalled();
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it('keeps theme choice out of logged-out /login; the stored choice still applies', async () => {
    useThemeStore.setState({ theme: 'dark' });
    const { client } = makeClient({
      listAuthorizedWorkspaces: vi.fn().mockRejectedValue(AUTH_REQUIRED()),
    });
    renderApp('/login', client);
    await screen.findByRole('form', { name: /account access/i });
    expect(screen.queryByRole('button', { name: /Color theme/ })).not.toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('data-color-scheme', 'dark');
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
  });

  it('opens the accessible reference-composed gate only for typed unauthenticated, including deep routes', async () => {
    const failure = AUTH_REQUIRED();
    const listAuthorizedWorkspaces = vi.fn().mockRejectedValue(failure);
    const { client, forbidden } = makeClient({
      listAuthorizedWorkspaces,
    });
    const { container, queryClient } = renderApp('/w/ws1/t/deep-thread', client);

    await screen.findByRole('form', { name: /account access/i });
    expectAccountGate();
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
    expect(await screen.findByRole('button', { name: /sign up/i })).toBeEnabled();
    expect(screen.getByRole('heading')).toHaveTextContent(/account|openkit/i);
    expect(
      await axe(container, { rules: { 'color-contrast': { enabled: false } } })
    ).toHaveNoViolations();
    expectSettledAccountQuery(queryClient, 'error', failure);
    expect(forbidden.meta).not.toHaveBeenCalled();
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it('supports keyboard-only traversal and activation of the account gate', async () => {
    const authPending = deferred<never>();
    const signIn = vi.fn().mockReturnValue(authPending.promise);
    const { client, forbidden } = makeClient({
      listAuthorizedWorkspaces: vi.fn().mockRejectedValue(AUTH_REQUIRED()),
      signIn,
    });
    const { queryClient } = renderApp('/', client);

    await screen.findByRole('form', { name: /account access/i });
    const user = userEvent.setup();
    const { email, password } = credentialInputs();
    const submit = screen.getByRole('button', { name: /sign in/i });
    await tabTo(user, email);
    await user.keyboard(EMAIL);
    await tabTo(user, password);
    await user.keyboard(PASSWORD);
    await tabTo(user, submit);
    await user.keyboard('{Enter}');

    expect(signIn).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD });
    expectAccountMutation(queryClient, 'pending');
    expect(forbidden.meta).not.toHaveBeenCalled();
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it('renders authenticated Account as a real neutral Settings route with Sign Out', async () => {
    const protectedRead = deferred<typeof PRODUCT_WORKSPACES>();
    const { client, forbidden, listAuthorizedWorkspaces } = makeClient({
      listAuthorizedWorkspaces: vi.fn().mockReturnValue(protectedRead.promise),
    });
    const { container, queryClient } = renderApp('/settings/account', client);

    await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(1));
    expectFetchingAccountQuery(queryClient);
    expect(forbidden.meta).not.toHaveBeenCalled();
    protectedRead.resolve(PRODUCT_WORKSPACES);
    expect(await screen.findByRole('heading', { name: 'Account' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Not found' })).not.toBeInTheDocument();
    expect(screen.queryByText("This page doesn't exist")).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sign out/i })).toBeEnabled();
    expect(screen.getByRole('navigation')).toHaveAccessibleName('Settings sections');
    expect(screen.getByRole('main')).not.toHaveTextContent(
      /server mode|local mode|sign[ -]?up.*(?:enabled|disabled|available|unavailable)|deployment|\bhost(?:name)?\b|localhost|127\.0\.0\.1|https?:\/\//i
    );
    expect(
      await axe(container, { rules: { 'color-contrast': { enabled: false } } })
    ).toHaveNoViolations();
    expectSettledAccountQuery(queryClient, 'success', PRODUCT_WORKSPACES);
    expectMetaAfterProtectedRead(forbidden, listAuthorizedWorkspaces, 0);
    expectNoDeploymentAdmissionProbes(forbidden);
  });

  it('Retry repeats the protected read and enters only after that read succeeds', async () => {
    const failure = new TypeError('Failed to fetch');
    const successfulRetry = deferred<{ items: never[] }>();
    const response = { items: [] };
    const listAuthorizedWorkspaces = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockReturnValueOnce(successfulRetry.promise);
    const { client, forbidden } = makeClient({ listAuthorizedWorkspaces });
    const { queryClient } = renderApp('/', client);

    const retry = await screen.findByRole('button', { name: /try again|retry/i });
    expectSettledAccountQuery(queryClient, 'error', failure);
    expect(forbidden.meta).not.toHaveBeenCalled();
    await userEvent.click(retry);
    await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2));
    expectFetchingAccountQuery(queryClient);
    expect(forbidden.meta).not.toHaveBeenCalled();
    successfulRetry.resolve(response);
    expect(await screen.findByRole('navigation')).toBeInTheDocument();
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2);
    expectSettledAccountQuery(queryClient, 'success', response);
    expectMetaAfterProtectedRead(forbidden, listAuthorizedWorkspaces, 1);
    expectNoDeploymentAdmissionProbes(forbidden);
  });
});

describe('email/password session operations', () => {
  const transitions = [
    { operation: 'signIn', outcome: 'success' },
    { operation: 'signIn', outcome: 'typed unauthenticated' },
    { operation: 'signIn', outcome: 'non-401 failure' },
    { operation: 'signUp', outcome: 'success' },
    { operation: 'signUp', outcome: 'typed unauthenticated' },
    { operation: 'signUp', outcome: 'non-401 failure' },
    { operation: 'signOut', outcome: 'success' },
    { operation: 'signOut', outcome: 'typed unauthenticated' },
    { operation: 'signOut', outcome: 'non-401 failure' },
  ] as const;

  it.each(transitions)(
    '$operation waits for its protected read before settling $outcome',
    async ({ operation, outcome }) => {
      const initialFailure = AUTH_REQUIRED();
      const protectedRead = deferred<typeof PRODUCT_WORKSPACES>();
      const retryRead = deferred<typeof PRODUCT_WORKSPACES>();
      const authResponse =
        operation === 'signOut'
          ? { success: true }
          : operation === 'signIn'
            ? { redirect: false, token: RESPONSE_TOKEN, user: AUTH_USER }
            : { token: RESPONSE_TOKEN, user: AUTH_USER };
      const authOperation = deferred<typeof authResponse>();
      const auth = vi.fn().mockReturnValue(authOperation.promise);
      const listAuthorizedWorkspaces =
        operation === 'signOut'
          ? vi
              .fn()
              .mockResolvedValueOnce(PRODUCT_WORKSPACES)
              .mockReturnValueOnce(protectedRead.promise)
              .mockReturnValueOnce(retryRead.promise)
          : vi
              .fn()
              .mockRejectedValueOnce(initialFailure)
              .mockReturnValueOnce(protectedRead.promise)
              .mockReturnValueOnce(retryRead.promise);
      const { client, forbidden } = makeClient({
        listAuthorizedWorkspaces,
        [operation]: auth,
      });
      const { queryClient } = renderApp(
        operation === 'signOut' ? '/settings/account' : '/',
        client
      );

      if (operation === 'signOut') {
        const signOut = await screen.findByRole('button', { name: /sign out/i });
        expectSettledAccountQuery(queryClient, 'success', PRODUCT_WORKSPACES);
        expectMetaAfterProtectedRead(forbidden, listAuthorizedWorkspaces, 0);
        await userEvent.click(signOut);
        expect(auth).toHaveBeenCalledWith();
      } else {
        await screen.findByRole('form', { name: /account access/i });
        expectSettledAccountQuery(queryClient, 'error', initialFailure);
        expect(forbidden.meta).not.toHaveBeenCalled();
        await submitAuth(operation);
        expect(auth).toHaveBeenCalledWith(
          operation === 'signIn'
            ? { email: EMAIL, password: PASSWORD }
            : { email: EMAIL, name: 'Account User', password: PASSWORD }
        );
      }

      const metaCallsBeforeAuthSettlement = forbidden.meta.mock.calls.length;
      expectAccountMutation(queryClient, 'pending');
      expect(forbidden.meta).toHaveBeenCalledTimes(metaCallsBeforeAuthSettlement);
      authOperation.resolve(authResponse);
      await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2));
      await waitFor(expectProtectedReadPending);
      expect(forbidden.meta).toHaveBeenCalledTimes(metaCallsBeforeAuthSettlement);
      expect(auth.mock.invocationCallOrder[0]).toBeLessThan(
        listAuthorizedWorkspaces.mock.invocationCallOrder[1] as number
      );

      if (outcome === 'success') {
        const response = { items: [] };
        protectedRead.resolve(response);
        expect(await screen.findByRole('navigation')).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
        expectMetaAfterProtectedRead(
          forbidden,
          listAuthorizedWorkspaces,
          1,
          metaCallsBeforeAuthSettlement
        );
      } else if (outcome === 'typed unauthenticated') {
        const failure = AUTH_REQUIRED();
        protectedRead.reject(failure);
        await waitFor(expectAccountGate);
        expect(forbidden.meta).toHaveBeenCalledTimes(metaCallsBeforeAuthSettlement);
      } else {
        const failure = new TypeError('Failed to fetch');
        protectedRead.reject(failure);
        const retry = await screen.findByRole('button', { name: /try again|retry/i });
        expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t|failed|try again/i);
        expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
        expect(forbidden.meta).toHaveBeenCalledTimes(metaCallsBeforeAuthSettlement);
        await userEvent.click(retry);
        await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(3));
        await waitFor(expectProtectedReadPending);
        expect(forbidden.meta).toHaveBeenCalledTimes(metaCallsBeforeAuthSettlement);
        expect(auth).toHaveBeenCalledTimes(1);
        const retryResponse = { items: [] };
        retryRead.resolve(retryResponse);
        expect(await screen.findByRole('navigation')).toBeInTheDocument();
        expectMetaAfterProtectedRead(
          forbidden,
          listAuthorizedWorkspaces,
          2,
          metaCallsBeforeAuthSettlement
        );
      }

      expect(auth).toHaveBeenCalledTimes(1);
      expectNoDeploymentAdmissionProbes(forbidden);
    }
  );

  it.each(['signIn', 'signUp'] as const)(
    '%s clears a failed password and retains no credential-bearing error field',
    async (mode) => {
      const poisonValues = [EMAIL, PASSWORD, RESPONSE_EMAIL, RESPONSE_TOKEN];
      const guards = guardSensitiveSinks(poisonValues);
      const failure = poisonAuthFailure();
      const inspectedFailure = inspectRetained(failure);
      expect(inspectedFailure).toContain('status:422');
      expect(inspectedFailure).toContain(`code:auth.failed.${PASSWORD}`);
      expect(inspectedFailure).toContain('details:credential:');
      expect(inspectedFailure).toContain(`path:credentials|${EMAIL}`);
      expect(inspectedFailure).toContain(`requestId:request-${RESPONSE_TOKEN}`);
      expect(inspectedFailure).toContain(`email:${RESPONSE_EMAIL}`);

      const initialFailure = AUTH_REQUIRED();
      const authPending = deferred<never>();
      const auth = vi.fn().mockReturnValue(authPending.promise);
      const { client, forbidden } = makeClient({
        listAuthorizedWorkspaces: vi.fn().mockRejectedValue(initialFailure),
        [mode]: auth,
      });
      const { queryClient } = renderApp('/', client);
      await screen.findByRole('form', { name: /account access/i });
      expectSettledAccountQuery(queryClient, 'error', initialFailure);
      expect(forbidden.meta).not.toHaveBeenCalled();
      const inputs = await submitAuth(mode);

      expectAccountMutation(queryClient, 'pending');
      expect(
        screen.getByRole('button', { name: mode === 'signIn' ? /sign in/i : /sign up/i })
      ).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent(/signing in|signing up|working/i);
      expect(inputs.password).toBeDisabled();
      authPending.reject(failure);
      expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t|failed|try again/i);
      expect(inputs.password).toHaveValue('');
      expect(inputs.email).toHaveValue(EMAIL);
      expect(auth).toHaveBeenCalledWith(
        mode === 'signIn'
          ? { email: EMAIL, password: PASSWORD }
          : { email: EMAIL, name: 'Account User', password: PASSWORD }
      );
      expectSanitizedAccountMutation(queryClient, 'error', poisonValues);

      const retained = retainedAccountSurfaces(queryClient, guards);
      for (const poison of poisonValues) {
        expect(retained).not.toContain(poison);
      }
      expect(guards.getItem).not.toHaveBeenCalledWith(expect.stringMatching(/auth|session/i));
      expect(guards.setItem).not.toHaveBeenCalledWith(
        expect.stringMatching(/auth|session/i),
        expect.anything()
      );
      expect(forbidden.meta).not.toHaveBeenCalled();
      expectNoDeploymentAdmissionProbes(forbidden);
    }
  );

  it.each(['signIn', 'signUp'] as const)(
    '%s retains neither credentials nor its auth response while the protected read is pending or settled',
    async (mode) => {
      const poisonValues = [EMAIL, PASSWORD, RESPONSE_EMAIL, RESPONSE_TOKEN];
      const guards = guardSensitiveSinks(poisonValues);
      const initialFailure = AUTH_REQUIRED();
      const protectedRead = deferred<typeof PRODUCT_WORKSPACES>();
      const authResponse =
        mode === 'signIn'
          ? { redirect: false, token: RESPONSE_TOKEN, user: AUTH_USER }
          : { token: RESPONSE_TOKEN, user: AUTH_USER };
      const authOperation = deferred<typeof authResponse>();
      const auth = vi.fn().mockReturnValue(authOperation.promise);
      const listAuthorizedWorkspaces = vi
        .fn()
        .mockRejectedValueOnce(initialFailure)
        .mockReturnValueOnce(protectedRead.promise);
      const { client, forbidden } = makeClient({
        listAuthorizedWorkspaces,
        [mode]: auth,
      });
      const { queryClient } = renderApp('/', client);

      await screen.findByRole('form', { name: /account access/i });
      expectSettledAccountQuery(queryClient, 'error', initialFailure);
      expect(forbidden.meta).not.toHaveBeenCalled();
      await submitAuth(mode);
      expectAccountMutation(queryClient, 'pending');
      authOperation.resolve(authResponse);
      await waitFor(() => expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2));
      await waitFor(expectProtectedReadPending);
      expect(forbidden.meta).not.toHaveBeenCalled();
      expect(auth).toHaveBeenCalledWith(
        mode === 'signIn'
          ? { email: EMAIL, password: PASSWORD }
          : { email: EMAIL, name: 'Account User', password: PASSWORD }
      );
      for (const poison of poisonValues) {
        expect(retainedAccountSurfaces(queryClient, guards)).not.toContain(poison);
      }

      const response = { items: [] };
      protectedRead.resolve(response);
      expect(await screen.findByRole('navigation')).toBeInTheDocument();
      expectMetaAfterProtectedRead(forbidden, listAuthorizedWorkspaces, 1);
      for (const poison of poisonValues) {
        expect(retainedAccountSurfaces(queryClient, guards)).not.toContain(poison);
      }
      expectNoDeploymentAdmissionProbes(forbidden);
    }
  );

  it.each([
    ['signIn', 'was only read'],
    ['signUp', 'was only read'],
    ['signOut', 'was only read'],
    ['signIn', 'was accepted'],
    ['signIn', 'could not be accepted'],
    ['signIn', 'is accepted only then'],
    ['signIn', 'cannot be accepted, which Core says only then'],
  ] as const)(
    '%s leaves nothing of the invitation of the person before, which %s',
    async (operation, decision) => {
      const before = {
        ...PENDING_INVITATION,
        invitationId: 'inv_00000000-0000-7b87-a43d-43110c5af97d',
        inviteeUserId: 'usr_00000000-0000-754f-a2d3-9b6be9284dc4',
        workspaceId: 'ws_00000000-0000-7722-a92c-91dbcdd3cc2b',
      };
      const next = {
        ...PENDING_INVITATION,
        invitationId: 'inv_00000000-0000-7a8c-af79-5ac14b8eeadc',
        inviteeUserId: 'usr_00000000-0000-706e-9d8d-e7df35cc2ab2',
        workspaceId: 'ws_00000000-0000-7d56-970a-929068c925db',
      };
      const privateValues = [before.invitationId, before.inviteeUserId, before.workspaceId];
      useWorkspaceStore.setState({ currentWorkspaceId: before.workspaceId });
      const guards = guardSensitiveSinks(privateValues);
      const answer = deferred<unknown>();
      const conflict = await coreFailure(409, 'revision_conflict', 'Invitation changed.');
      const settle = () =>
        decision.startsWith('is') || decision === 'was accepted'
          ? answer.resolve({
              invitation: {
                ...before,
                acceptedAt: MEMBER_UPDATED_AT,
                effectiveStatus: 'accepted' as const,
                revision: 22,
              },
            })
          : answer.reject(conflict);
      const nextList = deferred<{ items: (typeof next)[] }>();
      let changed = false;
      const listMyWorkspaceInvitations = vi.fn(
        (): Promise<unknown> => (changed ? nextList.promise : Promise.resolve({ items: [before] }))
      );
      const acceptWorkspaceInvitation = vi.fn(() => answer.promise);
      const { client, listAuthorizedWorkspaces } = makeSharingClient({
        methods: { acceptWorkspaceInvitation, listMyWorkspaceInvitations },
      });
      const auth = client.auth.email[operation] as ReturnType<typeof vi.fn>;
      auth.mockImplementation(async () => {
        changed = true;
        return { success: true };
      });
      const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
      });
      /** The client that the page uses now. */
      let current = queryClient;
      const tree = (isShown: boolean) => (
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <AccountScope>
              <ChangeAccount operation={operation} />
              {isShown ? (
                <MyFirstInvitation
                  onClient={(used) => {
                    current = used;
                  }}
                />
              ) : null}
            </AccountScope>
          </CoreClientProvider>
        </QueryClientProvider>
      );
      const page = render(tree(true));
      await screen.findByText(new RegExp(before.invitationId));
      if (decision !== 'was only read') {
        await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
        await waitFor(() => expect(acceptWorkspaceInvitation).toHaveBeenCalledTimes(1));
      }
      if (decision === 'was accepted' || decision === 'could not be accepted') {
        settle();
        await waitFor(() =>
          expect(screen.getByLabelText('Decision')).toHaveTextContent(/success|error/)
        );
      }

      // A settled decision reads the list again, still for the person before.
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const readsBefore = listMyWorkspaceInvitations.mock.calls.length;
      const workspacesBefore = listAuthorizedWorkspaces.mock.calls.length;
      await userEvent.click(screen.getByRole('button', { name: operation }));
      await waitFor(() =>
        expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(workspacesBefore + 1)
      );
      page.rerender(tree(false));
      page.rerender(tree(true));
      await waitFor(() =>
        expect(listMyWorkspaceInvitations).toHaveBeenCalledTimes(readsBefore + 1)
      );
      const expectNothingBefore = () => {
        const retained = retainedAccountSurfaces(current, guards);
        for (const value of privateValues) expect(retained).not.toContain(value);
      };
      expectNothingBefore();
      if (decision !== 'was only read') await act(async () => settle());
      expectNothingBefore();
      await act(async () => nextList.resolve({ items: [next] }));
      expect(await screen.findByText(new RegExp(next.invitationId))).toBeVisible();
      expectNothingBefore();
      expect(listMyWorkspaceInvitations).toHaveBeenCalledTimes(readsBefore + 1);
    }
  );
});

describe('selected-Workspace member management', () => {
  it.each([
    ['Remove', /remove member/i],
    ['Transfer', /transfer ownership/i],
  ] as const)(
    'closes %s confirmation when the same member is selected in another cached Workspace',
    async (_operation, action) => {
      const firstWorkspaceId = OWNER_WORKSPACES.items[0]!.workspace.id;
      const secondWorkspaceId = OWNER_WORKSPACES.items[1]!.workspace.id;
      const listWorkspaceMembers = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({
          items: [
            { ...OWNER_MEMBER, workspaceId },
            { ...EDITOR_MEMBER, workspaceId },
          ],
        }));
      const { client, methods } = makeSharingClient({ methods: { listWorkspaceMembers } });
      useWorkspaceStore.setState({ currentWorkspaceId: firstWorkspaceId });
      const { queryClient } = renderApp('/settings/account', client);
      const members = await screen.findByRole('region', { name: 'Workspace members' });
      const member = await within(members).findByRole('row', {
        name: new RegExp(`${EDITOR_MEMBER.userId}.*member`, 'i'),
      });
      queryClient.setQueryData(['account', 'workspace-members', secondWorkspaceId], {
        items: [
          { ...OWNER_MEMBER, workspaceId: secondWorkspaceId },
          { ...EDITOR_MEMBER, workspaceId: secondWorkspaceId },
        ],
      });
      queryClient.setQueryData(['account', 'workspace-invitations', secondWorkspaceId], {
        items: [],
      });
      const user = userEvent.setup();
      await user.click(await revealRowAction(user, member, action));
      const oldDialog = screen.getByRole('dialog', { name: /confirm/i });
      act(() => useWorkspaceStore.setState({ currentWorkspaceId: secondWorkspaceId }));
      await waitFor(() =>
        expect(listWorkspaceMembers).toHaveBeenCalledWith({ workspaceId: secondWorkspaceId })
      );
      expect(methods.removeWorkspaceMember).not.toHaveBeenCalled();
      expect(methods.transferWorkspaceOwnership).not.toHaveBeenCalled();
      await waitFor(() => expect(oldDialog).not.toBeInTheDocument());
      expect(screen.queryByRole('dialog', { name: /confirm/i })).not.toBeInTheDocument();
    }
  );

  it('reads only the selected Workspace and renders ownership identity and invitation lifecycle without email', async () => {
    const memberRead = deferred<typeof WORKSPACE_MEMBERS>();
    const invitationRead = deferred<typeof WORKSPACE_INVITATIONS>();
    const listWorkspaceMembers = vi.fn().mockReturnValue(memberRead.promise);
    const listWorkspaceInvitations = vi.fn().mockReturnValue(invitationRead.promise);
    const { client, forbidden, methods } = makeSharingClient({
      coreWorkspaces: [
        { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Authorized Workspace' },
        { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Other Authorized Workspace' },
      ],
      methods: { listWorkspaceInvitations, listWorkspaceMembers },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { container } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    expect(screen.getByRole('status', { name: /workspace members/i })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: /workspace invitations/i })).toBeInTheDocument();
    expect(listWorkspaceMembers.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
    ]);
    expect(listWorkspaceInvitations.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
    ]);
    memberRead.resolve(WORKSPACE_MEMBERS);
    invitationRead.resolve(WORKSPACE_INVITATIONS);

    await waitFor(() => {
      expect(
        within(screen.getByRole('region', { name: 'Workspace members' })).getByRole('row', {
          name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i,
        })
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole('region', { name: 'Workspace invitations' })).getByRole('row', {
          name: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
        })
      ).toBeInTheDocument();
    });
    const members = screen.getByRole('region', { name: 'Workspace members' });
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    expect(
      within(members).getByRole('row', { name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', {
        name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
      })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', {
        name: /usr_00000000-0000-74e6-acb7-da1cb380abb8.*member/i,
      })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', { name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', {
        name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
      })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', {
        name: /usr_00000000-0000-74e6-acb7-da1cb380abb8.*member/i,
      })
    ).toBeInTheDocument();
    expect(
      within(members).getByRole('row', {
        name: /usr_00000000-0000-7426-baf1-cae1728c9fe4.*removed/i,
      })
    ).toBeInTheDocument();
    for (const invitation of WORKSPACE_INVITATIONS.items) {
      expect(
        within(invitations).getByRole('row', {
          name: new RegExp(`${invitation.inviteeUserId}.*${invitation.effectiveStatus}`, 'i'),
        })
      ).toBeInTheDocument();
    }
    expect(
      within(members).getByRole('row', { name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i })
    ).not.toHaveTextContent(/remove|leave/i);
    const user = userEvent.setup();
    await expectNoRowAction(
      user,
      within(members).getByRole('row', {
        name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i,
      }),
      /change access|remove member|transfer ownership/i
    );
    await expectNoRowAction(
      user,
      within(members).getByRole('row', {
        name: /usr_00000000-0000-7426-baf1-cae1728c9fe4.*removed/i,
      }),
      /change access|remove member|transfer ownership/i
    );
    expect(
      await revealRowAction(
        user,
        within(members).getByRole('row', {
          name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
        }),
        /transfer ownership/i
      )
    ).toBeEnabled();
    await user.keyboard('{Escape}');
    expect(
      await revealRowAction(
        user,
        within(members).getByRole('row', {
          name: /usr_00000000-0000-74e6-acb7-da1cb380abb8.*member/i,
        }),
        /transfer ownership/i
      )
    ).toBeEnabled();
    await user.keyboard('{Escape}');
    const pending = within(invitations).getByRole('row', {
      name: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
    });
    expect(await revealRowAction(user, pending, /revoke invitation/i)).toBeEnabled();
    await user.keyboard('{Escape}');
    for (const invitation of [
      EXPIRED_INVITATION,
      ACCEPTED_INVITATION,
      DECLINED_INVITATION,
      REVOKED_INVITATION,
    ]) {
      await expectNoRowAction(
        user,
        within(invitations).getByRole('row', {
          name: new RegExp(`${invitation.inviteeUserId}.*${invitation.effectiveStatus}`, 'i'),
        }),
        /revoke invitation/i
      );
    }
    expect(listWorkspaceMembers.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
    ]);
    expect(listWorkspaceInvitations.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
    ]);
    expect(document.body.textContent).not.toMatch(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(1);
    expect(methods.leaveWorkspace).not.toHaveBeenCalled();
    expectNoDeploymentAdmissionProbes(forbidden);
    expect(
      await axe(container, { rules: { 'color-contrast': { enabled: false } } })
    ).toHaveNoViolations();
  });

  it.each([
    {
      empty: /no invitations/i,
      failedMethod: 'listWorkspaceInvitations',
      failedRegion: 'Workspace invitations',
      recoveredRow: null,
      retryResponse: { items: [] },
      stableMethod: 'listWorkspaceMembers',
      stableRegion: 'Workspace members',
      stableResponse: { items: [OWNER_MEMBER] },
      stableRow: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i,
    },
    {
      empty: null,
      failedMethod: 'listWorkspaceMembers',
      failedRegion: 'Workspace members',
      recoveredRow: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i,
      retryResponse: { items: [OWNER_MEMBER] },
      stableMethod: 'listWorkspaceInvitations',
      stableRegion: 'Workspace invitations',
      stableResponse: WORKSPACE_INVITATIONS,
      stableRow: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
    },
  ] as const)(
    'retries only failed owner read $failedMethod and preserves the other collection',
    async ({
      empty,
      failedMethod,
      failedRegion,
      recoveredRow,
      retryResponse,
      stableMethod,
      stableRegion,
      stableResponse,
      stableRow,
    }) => {
      const failure = new ApiCallError(503, `${failedRegion} unavailable.`, {
        code: 'core.unavailable',
      });
      const failedRead = vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(retryResponse);
      const stableRead = vi.fn().mockResolvedValue(stableResponse);
      const { client } = makeSharingClient({
        methods: { [failedMethod]: failedRead, [stableMethod]: stableRead },
      });
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      const stableCollection = screen.getByRole('region', { name: stableRegion });
      const stableRecord = await within(stableCollection).findByRole('row', { name: stableRow });
      const failedCollection = screen.getByRole('region', { name: failedRegion });
      const alert = await within(failedCollection).findByRole('alert');
      expect(alert).toHaveTextContent(/couldn.t|failed|unavailable/i);
      const stableReads = stableRead.mock.calls.length;
      expect(failedRead).toHaveBeenCalledTimes(1);
      await userEvent.click(within(alert).getByRole('button', { name: /try again|retry/i }));

      await waitFor(() => expect(failedRead).toHaveBeenCalledTimes(2));
      if (empty) {
        expect(await within(failedCollection).findByText(empty)).toBeInTheDocument();
      } else {
        expect(
          await within(failedCollection).findByRole('row', { name: recoveredRow })
        ).toBeInTheDocument();
      }
      expect(stableRead).toHaveBeenCalledTimes(stableReads);
      expect(stableRecord).toBeInTheDocument();
    }
  );

  it('allows an active non-owner member to manage membership without any access-tier control', async () => {
    const { client, methods } = makeSharingClient({
      authorizedWorkspaces: {
        items: [{ ...OWNER_WORKSPACES.items[0], isOwner: false }],
      },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    renderApp('/settings/account', client);
    expect(await screen.findByText(/Workspace access: Active member/i)).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Workspace members' })).toBeInTheDocument();
    await waitFor(() => expect(methods.listWorkspaceMembers).toHaveBeenCalledOnce());
    expect(methods.listWorkspaceInvitations).toHaveBeenCalledOnce();
    expect(screen.queryByRole('combobox', { name: /access level/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save access/i })).not.toBeInTheDocument();
  });

  it('does not read membership when no Workspace is selected', async () => {
    const { client, methods } = makeSharingClient({
      authorizedWorkspaces: { items: [] },
      coreWorkspaces: [],
    });
    useWorkspaceStore.setState({ currentWorkspaceId: null });
    renderApp('/settings/account', client);
    expect(await screen.findByText(/No Workspace selected/)).toBeInTheDocument();
    expect(methods.listWorkspaceMembers).not.toHaveBeenCalled();
    expect(methods.listWorkspaceInvitations).not.toHaveBeenCalled();
  });

  it('shows the Quick Chat owner role without sharing controls or owner reads', async () => {
    const quickChat = {
      ...OWNER_WORKSPACES.items[0],
      workspace: {
        ...OWNER_WORKSPACES.items[0].workspace,
        id: 'ws_00000000-0000-77bd-b1bb-0f0c80265392',
        kind: 'personal' as const,
        name: 'Quick Chat',
      },
    };
    const { client, methods } = makeSharingClient({
      authorizedWorkspaces: { items: [quickChat] },
      coreWorkspaces: [{ id: quickChat.workspace.id, kind: 'personal', name: 'Quick Chat' }],
    });
    useWorkspaceStore.setState({ currentWorkspaceId: quickChat.workspace.id });
    renderApp('/settings/account', client);

    expect(await screen.findByText(/Workspace access: Active member.*Owner/i)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Workspace members' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Workspace invitations' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /leave workspace/i })).not.toBeInTheDocument();
    expect(methods.listWorkspaceMembers).not.toHaveBeenCalled();
    expect(methods.listWorkspaceInvitations).not.toHaveBeenCalled();
  });

  it('keeps an invite email transient while creating a full-member invitation and invents no directory or delivery flow', async () => {
    const failure = await coreFailure(422, 'invitee_unavailable', 'Invitation failed.');
    expect(parseWorkspaceSharingError(failure)?.code).toBe('invitee_unavailable');
    const invite = deferred<never>();
    const createWorkspaceInvitation = vi.fn().mockReturnValue(invite.promise);
    const { client, methods } = makeSharingClient({ methods: { createWorkspaceInvitation } });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    const user = userEvent.setup();
    const email = (await within(invitations).findByRole('textbox', {
      name: /invitee email/i,
    })) as HTMLInputElement;
    const submit = within(invitations).getByRole('button', { name: /create invitation|invite/i });
    const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
    await tabTo(user, email);
    await user.keyboard(EMAIL);
    await tabTo(user, submit);
    await user.keyboard('{Enter}');

    expect(createWorkspaceInvitation).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      ...{
        inviteeEmail: EMAIL,
      },
    });
    expect(submit).toBeDisabled();
    expect(within(invitations).getByRole('status')).toHaveTextContent(/creating|inviting/i);
    expect(
      within(invitations).queryByRole('button', { name: /send email|email link|directory/i })
    ).not.toBeInTheDocument();

    invite.reject(failure);
    expect(await within(invitations).findByRole('alert')).toHaveTextContent(/couldn.t|failed/i);
    expect(createWorkspaceInvitation).toHaveBeenCalledTimes(1);
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
  });

  it.each([
    {
      action: /revoke invitation/i,
      applicableCollection: 'invitations',
      expected: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          invitationId: 'inv_00000000-0000-7112-ab59-8b98f3c7a0f6',
          expectedRevision: 21,
        },
      ],
      method: 'revokeWorkspaceInvitation',
      response: {
        invitation: {
          ...PENDING_INVITATION,
          effectiveStatus: 'revoked' as const,
          revision: 22,
          revokedAt: MEMBER_UPDATED_AT,
        },
      },
      row: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
      settlementIdentity: /usr_00000000-0000-7be5-be91-ebcf883846d3/i,
      settlementState: /revoked/i,
      statusName: /workspace invitation operation/i,
      statusState:
        /usr_00000000-0000-7be5-be91-ebcf883846d3.*revoked|revoked.*usr_00000000-0000-7be5-be91-ebcf883846d3/i,
    },
    {
      action: /remove member/i,
      applicableCollection: 'members',
      expected: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
          expectedRevision: 11,
        },
      ],
      method: 'removeWorkspaceMember',
      response: {
        member: {
          ...EDITOR_MEMBER,
          isOwner: false,
          removedAt: MEMBER_UPDATED_AT,
          status: 'removed',
        },
      },
      row: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
      settlementIdentity: /usr_00000000-0000-7b55-a9d9-1852a5d31d88/i,
      settlementState: /removed/i,
      statusName: /workspace member operation/i,
      statusState:
        /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*removed|removed.*usr_00000000-0000-7b55-a9d9-1852a5d31d88/i,
    },
    {
      action: /transfer ownership/i,
      applicableCollection: 'members',
      expected: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          expectedRegistryRevision: 9,
          targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
        },
      ],
      method: 'transferWorkspaceOwnership',
      response: {
        workspace: {
          ...OWNER_WORKSPACES.items[0],
          isOwner: false,
          ownerUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
          registryRevision: 10,
        },
      },
      row: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
      settlementIdentity: /usr_00000000-0000-7b55-a9d9-1852a5d31d88/i,
      settlementState: /owner/i,
      statusName: /workspace ownership transfer/i,
      statusState:
        /ownership transferred.*usr_00000000-0000-7b55-a9d9-1852a5d31d88|usr_00000000-0000-7b55-a9d9-1852a5d31d88.*owner/i,
    },
    {
      action: /transfer ownership/i,
      applicableCollection: 'members',
      expected: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          expectedRegistryRevision: 9,
          targetUserId: 'usr_00000000-0000-74e6-acb7-da1cb380abb8',
        },
      ],
      method: 'transferWorkspaceOwnership',
      response: {
        workspace: {
          ...OWNER_WORKSPACES.items[0],
          isOwner: false,
          ownerUserId: 'usr_00000000-0000-74e6-acb7-da1cb380abb8',
          registryRevision: 10,
        },
      },
      row: /usr_00000000-0000-74e6-acb7-da1cb380abb8.*member/i,
      settlementIdentity: /usr_00000000-0000-74e6-acb7-da1cb380abb8/i,
      settlementState: /owner/i,
      statusName: /workspace ownership transfer/i,
      statusState: /ownership transferred.*usr_00000000-0000-74e6-acb7-da1cb380abb8/i,
    },
  ] as const)(
    'requires confirmation and sends the exact revision command once',
    async ({
      action,
      applicableCollection,
      expected,
      method,
      response,
      row,
      settlementIdentity,
      settlementState,
      statusName,
      statusState,
    }) => {
      const pending = deferred<unknown>();
      const operation = vi.fn().mockReturnValue(pending.promise);
      const targetUserId =
        method === 'transferWorkspaceOwnership' ? expected[0].targetUserId : null;
      const settledMembers =
        method === 'removeWorkspaceMember'
          ? [OWNER_MEMBER, response.member, VIEWER_MEMBER, REMOVED_MEMBER]
          : method === 'transferWorkspaceOwnership'
            ? [
                { ...OWNER_MEMBER, isOwner: false },
                {
                  ...EDITOR_MEMBER,
                  isOwner: targetUserId === 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
                },
                {
                  ...VIEWER_MEMBER,

                  isOwner: targetUserId === 'usr_00000000-0000-74e6-acb7-da1cb380abb8',
                },
                REMOVED_MEMBER,
              ]
            : WORKSPACE_MEMBERS.items;
      const settledInvitations =
        method === 'revokeWorkspaceInvitation'
          ? [response.invitation, ...WORKSPACE_INVITATIONS.items.slice(1)]
          : WORKSPACE_INVITATIONS.items;
      const listWorkspaceMembers = vi
        .fn()
        .mockResolvedValueOnce(WORKSPACE_MEMBERS)
        .mockResolvedValue({ items: settledMembers });
      const listWorkspaceInvitations = vi
        .fn()
        .mockResolvedValueOnce(WORKSPACE_INVITATIONS)
        .mockResolvedValue({ items: settledInvitations });
      const { client, listAuthorizedWorkspaces, methods } = makeSharingClient({
        methods: {
          [method]: operation,
          listWorkspaceInvitations,
          listWorkspaceMembers,
        },
      });
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      const region = screen.getByRole('region', {
        name:
          method === 'revokeWorkspaceInvitation' ? 'Workspace invitations' : 'Workspace members',
      });
      const target = await within(region).findByRole('row', { name: row });
      expect(target).not.toHaveTextContent(settlementState);
      expect(screen.queryByRole('status', { name: statusName })).not.toBeInTheDocument();
      const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
      const user = userEvent.setup();
      await user.click(await revealRowAction(user, target, action));
      expect(operation).not.toHaveBeenCalled();
      const dialog = screen.getByRole('dialog', { name: /confirm/i });
      await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
      expect(operation).not.toHaveBeenCalled();
      await user.click(await revealRowAction(user, target, action));
      const reopened = screen.getByRole('dialog', { name: /confirm/i });
      const confirm = within(reopened).getByRole('button', { name: /confirm/i });
      await user.click(confirm);

      await waitFor(() => expect(operation).toHaveBeenCalledTimes(1));
      expect(operation).toHaveBeenCalledWith({ ...expected[0], requestId: expect.any(String) });
      await waitFor(() =>
        expect(!confirm.isConnected || (confirm as HTMLButtonElement).disabled).toBe(true)
      );
      expect(methods.leaveWorkspace).not.toHaveBeenCalled();
      const collection =
        applicableCollection === 'invitations'
          ? methods.listWorkspaceInvitations
          : methods.listWorkspaceMembers;
      const unrelatedCollection =
        applicableCollection === 'invitations'
          ? methods.listWorkspaceMembers
          : methods.listWorkspaceInvitations;
      const collectionReads = collection.mock.calls.length;
      const unrelatedReads = unrelatedCollection.mock.calls.length;
      const workspaceReads = listAuthorizedWorkspaces.mock.calls.length;
      if (method === 'transferWorkspaceOwnership')
        listAuthorizedWorkspaces.mockResolvedValue({
          items: [response.workspace, ...OWNER_WORKSPACES.items.slice(1)],
        });
      pending.resolve(response);
      await expectScopedOperationSettlement({
        regionName:
          method === 'revokeWorkspaceInvitation' ? 'Workspace invitations' : 'Workspace members',
        rowIdentity: settlementIdentity,
        rowState: settlementState,
        statusName,
        statusState,
      });
      expect(collection.mock.calls.length).toBeLessThanOrEqual(collectionReads + 1);
      expect(unrelatedCollection).toHaveBeenCalledTimes(unrelatedReads);
      // Only a transfer changes the Workspace record, so only it reads the Workspace list again.
      expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(
        workspaceReads + (method === 'transferWorkspaceOwnership' ? 1 : 0)
      );
      expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    }
  );

  it('keeps the newer owner when a late transfer confirms after ownership returned', async () => {
    const user = userEvent.setup();
    const first = deferred<unknown>();
    const transferWorkspaceOwnership = vi.fn(() => first.promise);
    const { client, listAuthorizedWorkspaces } = makeSharingClient({
      methods: { transferWorkspaceOwnership },
    });
    const current = OWNER_WORKSPACES.items[0]!;
    useWorkspaceStore.setState({ currentWorkspaceId: current.workspace.id });
    renderApp('/settings/account', client);
    const members = await screen.findByRole('region', { name: 'Workspace members' });
    const editor = await within(members).findByRole('row', {
      name: new RegExp(EDITOR_MEMBER.userId),
    });
    await user.click(await revealRowAction(user, editor, /transfer ownership/i));
    const confirm = within(screen.getByRole('dialog', { name: /confirm/i })).getByRole('button', {
      name: /confirm/i,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(confirm);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_001);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(transferWorkspaceOwnership).toHaveBeenCalledOnce();
    expect(transferWorkspaceOwnership).toHaveBeenCalledWith({
      workspaceId: current.workspace.id,
      expectedRegistryRevision: 9,
      targetUserId: EDITOR_MEMBER.userId,
      requestId: expect.any(String),
    });
    const newer = { ...current, registryRevision: 11 };
    listAuthorizedWorkspaces.mockResolvedValue({
      items: [newer, ...OWNER_WORKSPACES.items.slice(1)],
    });
    const before = listAuthorizedWorkspaces.mock.calls.length;
    await user.click(await screen.findByRole('button', { name: 'Look again' }));
    await screen.findByText('The list is up to date now. Check whether your change is there.');
    expect(listAuthorizedWorkspaces.mock.calls.length).toBeGreaterThan(before);
    expect(screen.getByText(/Current owner:/i)).toHaveTextContent(current.ownerUserId);
    await act(async () =>
      first.resolve({
        workspace: {
          ...current,
          registryRevision: 10,
          isOwner: false,
          ownerUserId: EDITOR_MEMBER.userId,
        },
      })
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Look again' })).toBeNull());
    expect(screen.getByText(/Current owner:/i)).toHaveTextContent(current.ownerUserId);
    const ownerRow = within(members).getByRole('row', { name: new RegExp(current.ownerUserId) });
    expect(within(ownerRow).getByRole('status', { name: 'owner' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /leave workspace/i })).toBeNull();
    expect(transferWorkspaceOwnership).toHaveBeenCalledOnce();
  });

  it('preserves member controls and current ownership identity after transfer and navigation', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const transferredWorkspace = {
      ...OWNER_WORKSPACES.items[0],
      isOwner: false,
      ownerUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
      registryRevision: 10,
    };
    const transferWorkspaceOwnership = vi.fn(async () => {
      listAuthorizedWorkspaces.mockResolvedValue({
        items: [transferredWorkspace, ...OWNER_WORKSPACES.items.slice(1)],
      });
      return { workspace: transferredWorkspace };
    });
    const { client, listAuthorizedWorkspaces, methods } = makeSharingClient({
      methods: { transferWorkspaceOwnership },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const members = screen.getByRole('region', { name: 'Workspace members' });
    const editor = await within(members).findByRole('row', {
      name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
    });
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    const email = (await within(invitations).findByRole('textbox', {
      name: /invitee email/i,
    })) as HTMLInputElement;
    const user = userEvent.setup();
    await user.type(email, EMAIL);
    const authorizedReads = listAuthorizedWorkspaces.mock.calls.length;
    const memberReads = methods.listWorkspaceMembers.mock.calls.length;
    const invitationReads = methods.listWorkspaceInvitations.mock.calls.length;
    const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
    await user.click(await revealRowAction(user, editor, /transfer ownership/i));
    const dialog = screen.getByRole('dialog', { name: /confirm/i });
    await user.click(within(dialog).getByRole('button', { name: /confirm/i }));

    expect(transferWorkspaceOwnership).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      ...{
        expectedRegistryRevision: 9,
        targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
      },
    });
    expect(await screen.findByText(/Workspace access: Active member/i)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Workspace members' })).toBeInTheDocument();
    expect(
      screen.getByText(/Current owner: usr_00000000-0000-7b55-a9d9-1852a5d31d88/i)
    ).toBeInTheDocument();
    // The transfer reads the two records that it changed, each once.
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(authorizedReads + 1);
    await waitFor(() =>
      expect(methods.listWorkspaceMembers).toHaveBeenCalledTimes(memberReads + 1)
    );
    expect(methods.listWorkspaceInvitations).toHaveBeenCalledTimes(invitationReads);
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    expectNoRetainedInviteEmail(queryClient, guards);

    const appearanceNavigation = screen.getByRole('button', { name: 'Appearance' });
    await user.click(appearanceNavigation);
    await waitFor(() => expect(appearanceNavigation).toHaveAttribute('aria-current', 'page'));
    await user.click(screen.getByRole('button', { name: 'Account' }));

    expect(await screen.findByText(/Workspace access: Active member/i)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Workspace members' })).toBeInTheDocument();
    expect(
      screen.getByText(/Current owner: usr_00000000-0000-7b55-a9d9-1852a5d31d88/i)
    ).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: /invitee email/i })).toBeInTheDocument();
    expect(methods.listWorkspaceMembers).toHaveBeenCalledTimes(memberReads + 2);
    expect(methods.listWorkspaceInvitations).toHaveBeenCalledTimes(invitationReads + 1);
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    expectNoRetainedInviteEmail(queryClient, guards);
  });

  it('settles create success from its authoritative response or one invitation reread without retaining email', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const created = {
      ...PENDING_INVITATION,
      invitationId: 'inv_00000000-0000-7840-a756-95ca3f410ae4',
      inviteeUserId: 'usr_00000000-0000-71b9-8dce-8e9132a71227',
    };
    const listWorkspaceInvitations = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [created] });
    const createWorkspaceInvitation = vi.fn().mockResolvedValue({ invitation: created });
    const { client, listAuthorizedWorkspaces, methods } = makeSharingClient({
      methods: { createWorkspaceInvitation, listWorkspaceInvitations },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    expect(await within(invitations).findByText(/no invitations/i)).toBeInTheDocument();
    expect(
      within(invitations).queryByRole('row', { name: /usr_00000000-0000-71b9-8dce-8e9132a71227/i })
    ).not.toBeInTheDocument();
    const email = within(invitations).getByRole('textbox', {
      name: /invitee email/i,
    }) as HTMLInputElement;
    const user = userEvent.setup();
    await user.type(email, EMAIL);
    const invitationReads = listWorkspaceInvitations.mock.calls.length;
    const memberReads = methods.listWorkspaceMembers.mock.calls.length;
    const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
    const workspaceReads = listAuthorizedWorkspaces.mock.calls.length;
    await user.click(
      within(invitations).getByRole('button', { name: /create invitation|invite/i })
    );

    expect(createWorkspaceInvitation).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      ...{
        inviteeEmail: EMAIL,
      },
    });
    expect(
      await within(invitations).findByText('usr_00000000-0000-71b9-8dce-8e9132a71227')
    ).toBeInTheDocument();
    expect(listWorkspaceInvitations.mock.calls.length).toBeLessThanOrEqual(invitationReads + 1);
    expect(methods.listWorkspaceMembers).toHaveBeenCalledTimes(memberReads);
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(workspaceReads);
    await waitFor(() => expect(email).toHaveValue(''));
    expectNoRetainedInviteEmail(queryClient, guards, email);
  });

  it('lets an active member attempt an eligible command but preserves a typed server denial', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const denial = await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.');
    expect(parseWorkspaceSharingError(denial)?.code).toBe('workspace_access_denied');
    const removeWorkspaceMember = vi.fn().mockRejectedValue(denial);
    const { client, methods } = makeSharingClient({ methods: { removeWorkspaceMember } });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const members = screen.getByRole('region', { name: 'Workspace members' });
    const editor = await within(members).findByRole('row', {
      name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
    });
    const user = userEvent.setup();
    const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
    await user.click(await revealRowAction(user, editor, /remove member/i));
    const confirmation = await screen.findByRole('dialog');
    await user.click(within(confirmation).getByRole('button', { name: /^confirm$/i }));

    expect(await within(members).findByRole('alert')).toHaveTextContent(/access denied/i);
    expect(removeWorkspaceMember).toHaveBeenCalledTimes(1);
    expect(removeWorkspaceMember).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
      ...{
        expectedRevision: 11,
      },
    });
    expect(within(editor).getByRole('status', { name: /member/i })).toBeInTheDocument();
    expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    expectNoRetainedInviteEmail(queryClient, guards);
  });

  it.each([
    {
      action: /revoke invitation/i,
      code: 'invitation_not_pending',
      currentIdentity: /usr_00000000-0000-7be5-be91-ebcf883846d3/i,
      currentState: /revoked/i,
      nextRevision: null,
      expectedCall: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          invitationId: 'inv_00000000-0000-7112-ab59-8b98f3c7a0f6',
          expectedRevision: 21,
        },
      ],
      method: 'revokeWorkspaceInvitation',
      precludedState: /revoked/i,
      region: 'Workspace invitations',
      row: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
    },
    {
      action: /revoke invitation/i,
      code: 'revision_conflict',
      currentIdentity: /usr_00000000-0000-7be5-be91-ebcf883846d3/i,
      currentState: /pending/i,
      nextRevision: 99,
      expectedCall: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          invitationId: 'inv_00000000-0000-7112-ab59-8b98f3c7a0f6',
          expectedRevision: 21,
        },
      ],
      method: 'revokeWorkspaceInvitation',
      precludedState: null,
      region: 'Workspace invitations',
      row: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
    },
    {
      action: /remove member/i,
      code: 'revision_conflict',
      currentIdentity: /usr_00000000-0000-7b55-a9d9-1852a5d31d88/i,
      currentState: /Active member/i,
      nextRevision: 98,
      expectedCall: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
          expectedRevision: 11,
        },
      ],
      method: 'removeWorkspaceMember',
      precludedState: null,
      region: 'Workspace members',
      row: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
    },
    {
      action: /transfer ownership/i,
      code: 'revision_conflict',
      currentIdentity: /usr_00000000-0000-7b55-a9d9-1852a5d31d88/i,
      currentState: /owner/i,
      nextRevision: null,
      expectedCall: [
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          expectedRegistryRevision: 9,
          targetUserId: 'usr_00000000-0000-7b55-a9d9-1852a5d31d88',
        },
      ],
      method: 'transferWorkspaceOwnership',
      precludedState: /owner/i,
      region: 'Workspace members',
      row: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
    },
  ] as const)(
    'reads the current record after $code from $method without replaying the action',
    async ({
      action,
      code,
      currentIdentity,
      currentState,
      expectedCall,
      method,
      nextRevision,
      precludedState,
      region,
      row,
    }) => {
      const guards = guardSensitiveSinks([EMAIL]);
      const reason =
        code === 'invitation_not_pending'
          ? 'Workspace invitation is no longer pending.'
          : 'Workspace sharing conflict.';
      const operation = vi.fn().mockRejectedValue(await coreFailure(409, code, reason));
      const { client, methods, listAuthorizedWorkspaces } = makeSharingClient({
        methods: { [method]: operation },
      });
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      const { queryClient } = renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      const ownerRegion = within(screen.getByRole('region', { name: region }));
      const target = await ownerRegion.findByRole('row', { name: row });
      if (precludedState) expect(target).not.toHaveTextContent(precludedState);
      const read =
        method === 'revokeWorkspaceInvitation'
          ? methods.listWorkspaceInvitations
          : method === 'removeWorkspaceMember'
            ? methods.listWorkspaceMembers
            : listAuthorizedWorkspaces;
      const reads = read.mock.calls.length;
      const memberReads = methods.listWorkspaceMembers.mock.calls.length;
      if (method === 'revokeWorkspaceInvitation') {
        read.mockResolvedValue({
          items: [
            nextRevision === null
              ? {
                  ...PENDING_INVITATION,
                  effectiveStatus: 'revoked',
                  revokedAt: MEMBER_UPDATED_AT,
                  revision: 99,
                }
              : { ...PENDING_INVITATION, revision: nextRevision },
          ],
        });
      } else if (method === 'removeWorkspaceMember') {
        read.mockResolvedValue({
          items: [OWNER_MEMBER, { ...EDITOR_MEMBER, revision: nextRevision }],
        });
      } else {
        methods.listWorkspaceMembers.mockResolvedValue({
          items: [
            { ...OWNER_MEMBER, isOwner: false, revision: 96 },
            { ...EDITOR_MEMBER, isOwner: true, revision: 98 },
            { ...VIEWER_MEMBER, revision: 95 },
          ],
        });
        read.mockResolvedValue({
          items: [
            {
              ...OWNER_WORKSPACES.items[0],
              isOwner: false,
              ownerUserId: EDITOR_MEMBER.userId,
              registryRevision: 97,
            },
            OWNER_WORKSPACES.items[1],
          ],
        });
      }
      const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
      const user = userEvent.setup();
      const confirm = async (element: HTMLElement, command = action) => {
        await user.click(await revealRowAction(user, element, command));
        const dialog = screen.getByRole('dialog', { name: /confirm/i });
        await user.click(within(dialog).getByRole('button', { name: /confirm/i }));
      };
      await confirm(target);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        code === 'invitation_not_pending'
          ? reason
          : 'This record changed. Check the latest version.'
      );
      if (code === 'revision_conflict') expect(document.body).not.toHaveTextContent(reason);
      expect(read).toHaveBeenCalledTimes(reads + 1);
      await waitFor(() =>
        expect(ownerRegion.getByRole('row', { name: currentIdentity })).toHaveTextContent(
          currentState
        )
      );
      expect(operation).toHaveBeenCalledTimes(1);
      expect(operation).toHaveBeenCalledWith({ ...expectedCall[0], requestId: expect.any(String) });
      if (method === 'transferWorkspaceOwnership') {
        expect(methods.listWorkspaceMembers).toHaveBeenCalledTimes(memberReads + 1);
        expect(ownerRegion.getByText(/Current owner:/i)).toHaveTextContent(EDITOR_MEMBER.userId);
        methods.removeWorkspaceMember.mockRejectedValue(
          await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
        );
        await confirm(
          ownerRegion.getByRole('row', { name: new RegExp(VIEWER_MEMBER.userId) }),
          /remove member/i
        );
        await waitFor(() =>
          expect(methods.removeWorkspaceMember).toHaveBeenCalledExactlyOnceWith({
            requestId: expect.any(String),
            workspaceId: VIEWER_MEMBER.workspaceId,
            targetUserId: VIEWER_MEMBER.userId,
            expectedRevision: 95,
          })
        );
        expect(operation).toHaveBeenCalledTimes(1);
      }
      if (nextRevision !== null) {
        await confirm(ownerRegion.getByRole('row', { name: currentIdentity }));
        await waitFor(() => expect(operation).toHaveBeenCalledTimes(2));
        expect(operation).toHaveBeenLastCalledWith({
          ...expectedCall[0],
          requestId: expect.any(String),
          expectedRevision: nextRevision,
        });
        expect(operation.mock.calls[1][0].requestId).not.toBe(operation.mock.calls[0][0].requestId);
      }
      expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
      expectNoRetainedInviteEmail(queryClient, guards);
    }
  );

  it.each([
    ['workspace_access_denied', 403, /access denied/i],
    ['idempotency_key_conflict', 409, "Couldn't create that invitation."],
    ['recovery_required', 500, "We don't know if the invitation was created."],
  ] as const)(
    'keeps typed invite failure %s visible without automatic replay or email retention',
    async (code, status, label) => {
      const reason =
        code === 'workspace_access_denied'
          ? 'Workspace access denied.'
          : `Request detail for ${EMAIL}.`;
      const failure = await coreFailure(status, code, reason);
      if (code === 'workspace_access_denied') {
        expect(parseWorkspaceSharingError(failure)?.code).toBe(code);
      } else {
        expect(parseWorkspaceSharingError(failure)).toBeNull();
      }
      const createWorkspaceInvitation = vi.fn().mockRejectedValue(failure);
      const { client, methods } = makeSharingClient({ methods: { createWorkspaceInvitation } });
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      const { queryClient } = renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
      const email = (await within(invitations).findByRole('textbox', {
        name: /invitee email/i,
      })) as HTMLInputElement;
      const myInvitationReads = methods.listMyWorkspaceInvitations.mock.calls.length;
      await userEvent.type(email, EMAIL);
      await userEvent.click(
        within(invitations).getByRole('button', { name: /create invitation|invite/i })
      );
      const alert = await within(invitations).findByRole('alert');
      expect(alert).toHaveTextContent(label);
      expect(document.body).not.toHaveTextContent(EMAIL);
      if (code !== 'workspace_access_denied') expect(document.body).not.toHaveTextContent(reason);
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((m) => m.state)
        )
      ).not.toContain(EMAIL);
      expect(createWorkspaceInvitation).toHaveBeenCalledTimes(1);
      expect(createWorkspaceInvitation).toHaveBeenCalledWith({
        requestId: expect.any(String),
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        ...{
          inviteeEmail: EMAIL,
        },
      });
      expect(methods.listMyWorkspaceInvitations).toHaveBeenCalledTimes(myInvitationReads);
    }
  );

  it('keeps the access denial after the refused Workspace leaves the list', async () => {
    let accessEnded = false;
    const createWorkspaceInvitation = vi.fn().mockImplementation(async () => {
      accessEnded = true;
      throw await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.');
    });
    const { client, listAuthorizedWorkspaces } = makeSharingClient({
      methods: { createWorkspaceInvitation },
    });
    listAuthorizedWorkspaces.mockImplementation(async () =>
      accessEnded ? { items: [] } : OWNER_WORKSPACES
    );
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    const email = await within(invitations).findByRole('textbox', { name: /invitee email/i });
    await userEvent.type(email, EMAIL);
    await userEvent.click(
      within(invitations).getByRole('button', { name: /create invitation|invite/i })
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace access denied.');
    expect(await screen.findByText(/No Workspace selected/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /invitee email/i })).not.toBeInTheDocument();
    expect(screen.queryByText(EMAIL)).not.toBeInTheDocument();
    expect(createWorkspaceInvitation).toHaveBeenCalledTimes(1);
  });

  it('hides the access denial when the person selects another Workspace', async () => {
    let accessEnded = false;
    const secondWorkspace = OWNER_WORKSPACES.items[1]!;
    const createWorkspaceInvitation = vi.fn().mockImplementation(async () => {
      accessEnded = true;
      throw await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.');
    });
    const { client, listAuthorizedWorkspaces } = makeSharingClient({
      methods: { createWorkspaceInvitation },
    });
    listAuthorizedWorkspaces.mockImplementation(async () =>
      accessEnded ? { items: [secondWorkspace] } : OWNER_WORKSPACES
    );
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
    const email = await within(invitations).findByRole('textbox', { name: /invitee email/i });
    await userEvent.type(email, EMAIL);
    await userEvent.click(
      within(invitations).getByRole('button', { name: /create invitation|invite/i })
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace access denied.');
    expect(await screen.findByText(/No Workspace selected/)).toBeInTheDocument();
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: secondWorkspace.workspace.id }));
    const access = await screen.findByRole('region', { name: 'Current Workspace access' });
    expect(await within(access).findByText('Other Authorized Workspace')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Workspace access denied.')).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'remove member',
      act: async (user: ReturnType<typeof userEvent.setup>) => {
        const members = screen.getByRole('region', { name: 'Workspace members' });
        const editor = await within(members).findByRole('row', {
          name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
        });
        await user.click(await revealRowAction(user, editor, /remove member/i));
        const confirmation = await screen.findByRole('dialog');
        await user.click(within(confirmation).getByRole('button', { name: /^confirm$/i }));
      },
      method: 'removeWorkspaceMember' as const,
    },
    {
      name: 'revoke invitation',
      act: async (user: ReturnType<typeof userEvent.setup>) => {
        const invitations = screen.getByRole('region', { name: 'Workspace invitations' });
        const pending = await within(invitations).findByRole('row', {
          name: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
        });
        await user.click(await revealRowAction(user, pending, /revoke invitation/i));
        const confirmation = await screen.findByRole('dialog');
        await user.click(within(confirmation).getByRole('button', { name: /^confirm$/i }));
      },
      method: 'revokeWorkspaceInvitation' as const,
    },
  ])(
    'keeps the access denial after a refused $name removes the Workspace from the list',
    async ({ act: runAction, method }) => {
      let accessEnded = false;
      const denied = vi.fn().mockImplementation(async () => {
        accessEnded = true;
        throw await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.');
      });
      const { client, listAuthorizedWorkspaces } = makeSharingClient({
        methods: { [method]: denied },
      });
      listAuthorizedWorkspaces.mockImplementation(async () =>
        accessEnded ? { items: [] } : OWNER_WORKSPACES
      );
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      await runAction(userEvent.setup());

      expect(await screen.findByRole('alert')).toHaveTextContent('Workspace access denied.');
      expect(await screen.findByText(/No Workspace selected/)).toBeInTheDocument();
      expect(denied).toHaveBeenCalledTimes(1);
    }
  );

  it('shows a refused ownership transfer once', async () => {
    let accessEnded = false;
    const transferWorkspaceOwnership = vi.fn().mockImplementation(async () => {
      accessEnded = true;
      throw await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.');
    });
    const { client, listAuthorizedWorkspaces } = makeSharingClient({
      methods: { transferWorkspaceOwnership },
    });
    listAuthorizedWorkspaces.mockImplementation(async () =>
      accessEnded ? { items: [] } : OWNER_WORKSPACES
    );
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const members = screen.getByRole('region', { name: 'Workspace members' });
    const editor = await within(members).findByRole('row', {
      name: /usr_00000000-0000-7b55-a9d9-1852a5d31d88.*member/i,
    });
    const user = userEvent.setup();
    await user.click(await revealRowAction(user, editor, /transfer ownership/i));
    const confirmation = await screen.findByRole('dialog');
    await user.click(within(confirmation).getByRole('button', { name: /^confirm$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace access denied.');
    expect(await screen.findByText(/No Workspace selected/)).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(transferWorkspaceOwnership).toHaveBeenCalledTimes(1);
  });
});

describe('account-level My invitations', () => {
  it('reads the account collection directly without selected Workspace membership and renders pending plus every terminal lifecycle safely', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const myInvitationRead = deferred<typeof MY_INVITATIONS>();
    const listMyWorkspaceInvitations = vi.fn().mockReturnValue(myInvitationRead.promise);
    const { client, methods } = makeSharingClient({
      authorizedWorkspaces: { items: [] },
      coreWorkspaces: [],
      methods: { listMyWorkspaceInvitations },
    });
    const { container, queryClient } = renderApp('/settings/account', client);

    await screen.findByRole('heading', { name: 'Account' });
    const invitations = screen.getByRole('region', { name: 'My invitations' });
    expect(within(invitations).getByRole('status')).toHaveTextContent(/loading/i);
    expect(listMyWorkspaceInvitations.mock.calls).toEqual([[{}]]);
    expect(methods.listWorkspaceMembers).not.toHaveBeenCalled();
    expect(methods.listWorkspaceInvitations).not.toHaveBeenCalled();
    myInvitationRead.resolve(MY_INVITATIONS);

    const pending = await within(invitations).findByRole('row', {
      name: /ws_00000000-0000-7b10-9af8-12fd37a880e0.*pending|pending.*ws_00000000-0000-7b10-9af8-12fd37a880e0/i,
    });
    const otherPending = within(invitations).getByRole('row', {
      name: /ws_00000000-0000-7ec6-8e33-a3b1d758efc6.*pending|pending.*ws_00000000-0000-7ec6-8e33-a3b1d758efc6/i,
    });
    const user = userEvent.setup();
    expect(await revealRowAction(user, pending, /^accept/i)).toBeEnabled();
    await user.keyboard('{Escape}');
    expect(await revealRowAction(user, pending, /^decline/i)).toBeEnabled();
    await user.keyboard('{Escape}');
    expect(await revealRowAction(user, otherPending, /^accept/i)).toBeEnabled();
    await user.keyboard('{Escape}');
    for (const status of ['expired', 'accepted', 'declined', 'revoked'] as const) {
      const terminal = within(invitations).getByRole('row', {
        name: new RegExp(`ws_00000000-0000-7b10-9af8-12fd37a880e0.*${status}|${status}.*ws1`, 'i'),
      });
      await expectNoRowAction(user, terminal, /accept|decline/i);
    }
    expect(within(invitations).queryByText('Authorized Workspace')).not.toBeInTheDocument();
    expect(listMyWorkspaceInvitations.mock.calls).toEqual([[{}]]);
    expect(methods.listWorkspaceMembers).not.toHaveBeenCalled();
    expect(methods.listWorkspaceInvitations).not.toHaveBeenCalled();
    expectNoRetainedInviteEmail(queryClient, guards);
    expect(
      await axe(container, { rules: { 'color-contrast': { enabled: false } } })
    ).toHaveNoViolations();
  });

  it('shows authorized Workspace names first and keeps unknown nonmember invitations on Workspace ID', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const listMyWorkspaceInvitations = vi.fn().mockResolvedValue({
      items: [JOINED_PENDING_INVITATION, UNKNOWN_PENDING_INVITATION],
    });
    const { client, methods } = makeSharingClient({
      authorizedWorkspaces: JOINED_WORKSPACES,
      coreWorkspaces: [{ id: 'ws_00000000-0000-7174-8fab-67fae8e1decb', name: 'Team Seven' }],
      methods: { listMyWorkspaceInvitations },
    });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByRole('heading', { name: 'Account' });
    const invitations = screen.getByRole('region', { name: 'My invitations' });
    const named = await within(invitations).findByRole('row', {
      name: /team seven.*ws_00000000-0000-7174-8fab-67fae8e1decb.*pending|pending.*team seven.*ws_00000000-0000-7174-8fab-67fae8e1decb/i,
    });
    expect(
      within(named).getByText('Team Seven (ws_00000000-0000-7174-8fab-67fae8e1decb)')
    ).toBeInTheDocument();
    const unknown = within(invitations).getByRole('row', {
      name: /ws_00000000-0000-7744-93d6-d2f551c62efa.*pending|pending.*ws_00000000-0000-7744-93d6-d2f551c62efa/i,
    });
    expect(
      within(unknown).getByText('ws_00000000-0000-7744-93d6-d2f551c62efa')
    ).toBeInTheDocument();
    expect(within(unknown).queryByText('Team Seven')).not.toBeInTheDocument();
    expect(within(invitations).queryByText('Invented Workspace')).not.toBeInTheDocument();
    const user = userEvent.setup();
    expect(await revealRowAction(user, named, /^accept/i)).toBeEnabled();
    await user.keyboard('{Escape}');
    expect(await revealRowAction(user, unknown, /^decline/i)).toBeEnabled();
    expect(listMyWorkspaceInvitations.mock.calls).toEqual([[{}]]);
    expect(methods.listWorkspaceMembers.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7174-8fab-67fae8e1decb' }],
    ]);
    expect(methods.listWorkspaceInvitations.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7174-8fab-67fae8e1decb' }],
    ]);
    expectNoRetainedInviteEmail(queryClient, guards);
  });

  it('keeps My invitations error, retry, and empty state independent from selected-Workspace owner reads', async () => {
    const guards = guardSensitiveSinks([EMAIL]);
    const failure = new ApiCallError(403, `My invitations unavailable for ${EMAIL}.`, {
      code: 'workspace_access_denied',
    });
    expect(parseWorkspaceSharingError(failure)?.code).toBe('workspace_access_denied');
    const listMyWorkspaceInvitations = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ items: [] });
    const { client, methods } = makeSharingClient({
      methods: { listMyWorkspaceInvitations },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    expect(
      await within(screen.getByRole('region', { name: 'Workspace members' })).findByRole('row', {
        name: /usr_00000000-0000-7108-840f-833c46c69722.*owner/i,
      })
    ).toBeInTheDocument();
    expect(
      await within(screen.getByRole('region', { name: 'Workspace invitations' })).findByRole(
        'row',
        {
          name: /usr_00000000-0000-7be5-be91-ebcf883846d3.*pending/i,
        }
      )
    ).toBeInTheDocument();
    const invitations = screen.getByRole('region', { name: 'My invitations' });
    const alert = await within(invitations).findByRole('alert');
    expectNoRetainedInviteEmail(queryClient, guards);
    const memberReads = methods.listWorkspaceMembers.mock.calls.length;
    const ownerInvitationReads = methods.listWorkspaceInvitations.mock.calls.length;
    await userEvent.click(within(alert).getByRole('button', { name: /try again|retry/i }));

    expect(await within(invitations).findByText(/no invitations/i)).toBeInTheDocument();
    expect(listMyWorkspaceInvitations).toHaveBeenCalledTimes(2);
    expect(methods.listWorkspaceMembers).toHaveBeenCalledTimes(memberReads);
    expect(methods.listWorkspaceInvitations).toHaveBeenCalledTimes(ownerInvitationReads);
    expectNoRetainedInviteEmail(queryClient, guards);
  });

  it.each([
    [
      'acceptWorkspaceInvitation',
      /^accept/i,
      {
        ...PENDING_INVITATION,
        acceptedAt: MEMBER_UPDATED_AT,
        effectiveStatus: 'accepted' as const,
        revision: 22,
      },
      /accepted/i,
    ],
    [
      'declineWorkspaceInvitation',
      /^decline/i,
      {
        ...PENDING_INVITATION,
        declinedAt: MEMBER_UPDATED_AT,
        effectiveStatus: 'declined' as const,
        revision: 22,
      },
      /declined/i,
    ],
  ] as const)(
    'sends the exact current revision through %s and replaces the row from authoritative success',
    async (method, action, settledInvitation, settledState) => {
      const guards = guardSensitiveSinks([EMAIL]);
      const operation = deferred<{ invitation: typeof settledInvitation }>();
      const decision = vi.fn().mockReturnValue(operation.promise);
      const listMyWorkspaceInvitations = vi.fn().mockResolvedValue({
        items: [PENDING_INVITATION, OTHER_PENDING_INVITATION],
      });
      const { client } = makeSharingClient({
        authorizedWorkspaces: { items: [] },
        coreWorkspaces: [],
        methods: { [method]: decision, listMyWorkspaceInvitations },
      });
      const { queryClient } = renderApp('/settings/account', client);

      await screen.findByRole('heading', { name: 'Account' });
      const invitations = screen.getByRole('region', { name: 'My invitations' });
      const pending = await within(invitations).findByRole('row', {
        name: /ws_00000000-0000-7b10-9af8-12fd37a880e0.*pending|pending.*ws_00000000-0000-7b10-9af8-12fd37a880e0/i,
      });
      const user = userEvent.setup();
      await user.click(await revealRowAction(user, pending, action));
      const dialog = screen.queryByRole('dialog', { name: /confirm/i });
      if (dialog) {
        await user.click(within(dialog).getByRole('button', { name: /confirm/i }));
      }

      expect(decision.mock.calls).toEqual([
        [
          {
            requestId: expect.any(String),
            invitationId: 'inv_00000000-0000-7112-ab59-8b98f3c7a0f6',
            expectedRevision: 21,
          },
        ],
      ]);
      const invitationReads = listMyWorkspaceInvitations.mock.calls.length;
      listMyWorkspaceInvitations.mockResolvedValue({
        items: [settledInvitation, OTHER_PENDING_INVITATION],
      });
      operation.resolve({ invitation: settledInvitation });
      expect(
        await within(invitations).findByRole('row', {
          name: new RegExp(
            `ws_00000000-0000-7b10-9af8-12fd37a880e0.*${settledState.source}|${settledState.source}.*ws1`,
            'i'
          ),
        })
      ).toBeInTheDocument();
      const settledRows = within(invitations).getAllByRole('row');
      expect(settledRows).toHaveLength(2);
      expect(settledRows[0]).toHaveTextContent(
        new RegExp(
          `ws_00000000-0000-7b10-9af8-12fd37a880e0.*${settledState.source}|${settledState.source}.*ws1`,
          'i'
        )
      );
      expect(settledRows[1]).toHaveTextContent(
        /ws_00000000-0000-7ec6-8e33-a3b1d758efc6.*pending|pending.*ws_00000000-0000-7ec6-8e33-a3b1d758efc6/i
      );
      expect(decision).toHaveBeenCalledTimes(1);
      expect(listMyWorkspaceInvitations).toHaveBeenCalledTimes(invitationReads + 1);
      expectNoRetainedInviteEmail(queryClient, guards);
    }
  );
});

describe('selected-membership self-leave', () => {
  it('confirms one exact active non-owner leave and removes only its authoritative Workspace row', async () => {
    const leave = deferred<{ member: typeof SELF_REMOVED_MEMBER }>();
    const leaveWorkspace = vi.fn().mockReturnValue(leave.promise);
    const { client, listAuthorizedWorkspaces, methods } = makeSharingClient({
      authorizedWorkspaces: NON_OWNER_WORKSPACES,
      coreWorkspaces: [
        { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Authorized Workspace' },
        { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Other Authorized Workspace' },
      ],
      methods: { leaveWorkspace },
    });
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    expect(await screen.findByText(/Workspace access: Active member/i)).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Workspace members' })).toBeInTheDocument();
    expect(
      await screen.findByRole('region', { name: 'Workspace invitations' })
    ).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /leave workspace/i }));
    expect(leaveWorkspace).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: /confirm.*leave|leave.*confirm/i });
    const confirm = within(dialog).getByRole('button', { name: /confirm|leave/i });
    await user.click(confirm);

    expect(leaveWorkspace.mock.calls).toEqual([
      [
        {
          requestId: expect.any(String),
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          ...{ expectedRevision: 17 },
        },
      ],
    ]);
    expect(confirm).toBeDisabled();
    const authorizedReads = listAuthorizedWorkspaces.mock.calls.length;
    listAuthorizedWorkspaces.mockResolvedValue({ items: NON_OWNER_WORKSPACES.items.slice(1) });
    leave.resolve({ member: SELF_REMOVED_MEMBER });

    await waitFor(() =>
      expectAuthorizedWorkspaceIds(queryClient, ['ws_00000000-0000-7ec6-8e33-a3b1d758efc6'])
    );
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(authorizedReads + 1);
    expect(methods.listWorkspaceMembers.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      [{ workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' }],
    ]);
    expect(methods.listWorkspaceInvitations.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      [{ workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' }],
    ]);
    expect(await screen.findByRole('region', { name: 'Workspace members' })).toBeInTheDocument();
    expect(
      await screen.findByRole('region', { name: 'Workspace invitations' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('settles a removed membership after a conflict without replaying leave', async () => {
    const failure = await coreFailure(409, 'revision_conflict', 'Membership changed.');
    const leaveWorkspace = vi.fn().mockRejectedValue(failure);
    const { client, listAuthorizedWorkspaces, methods } = makeSharingClient({
      authorizedWorkspaces: NON_OWNER_WORKSPACES,
      coreWorkspaces: [
        { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Authorized Workspace' },
        { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Other Authorized Workspace' },
      ],
      methods: { leaveWorkspace },
    });
    listAuthorizedWorkspaces.mockImplementation(async () => ({
      items: leaveWorkspace.mock.calls.length
        ? NON_OWNER_WORKSPACES.items.slice(1)
        : NON_OWNER_WORKSPACES.items,
    }));
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
    const { queryClient } = renderApp('/settings/account', client);

    await screen.findByText(/Workspace access:/i);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /leave workspace/i }));
    const dialog = screen.getByRole('dialog', { name: /confirm.*leave|leave.*confirm/i });
    await user.click(within(dialog).getByRole('button', { name: /confirm|leave/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This record changed. Check the latest version.'
    );
    expect(document.body).not.toHaveTextContent('Membership changed.');
    expect(leaveWorkspace.mock.calls).toEqual([
      [
        {
          requestId: expect.any(String),
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          ...{ expectedRevision: 17 },
        },
      ],
    ]);
    await waitFor(() =>
      expectAuthorizedWorkspaceIds(queryClient, ['ws_00000000-0000-7ec6-8e33-a3b1d758efc6'])
    );
    expect(methods.listWorkspaceMembers.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      [{ workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' }],
    ]);
    expect(methods.listWorkspaceInvitations.mock.calls).toEqual([
      [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      [{ workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' }],
    ]);
  });

  it.each([
    ['workspace_access_denied', 403, /access denied/i],
    ['owner_transfer_required', 409, /transfer.*ownership|ownership.*transfer/i],
    [
      'idempotency_key_conflict',
      409,
      /OpenKit refused the change. Check the current Workspace records/i,
    ],
    ['recovery_required', 500, "We don't know if you left the Workspace."],
  ] as const)(
    'keeps self-leave failure %s truthful, resumes Workspace reads, and does not replay leave',
    async (code, status, outcome) => {
      const guards = guardSensitiveSinks([EMAIL]);
      const reason =
        code === 'workspace_access_denied'
          ? 'Workspace access denied.'
          : `Leave failed for ${EMAIL}.`;
      const failure = await coreFailure(status, code, reason);
      const leaveWorkspace = vi.fn().mockRejectedValue(failure);
      const { client, methods } = makeSharingClient({
        authorizedWorkspaces: NON_OWNER_WORKSPACES,
        coreWorkspaces: [
          { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Authorized Workspace' },
          { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Other Authorized Workspace' },
        ],
        methods: { leaveWorkspace },
      });
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
      const { queryClient } = renderApp('/settings/account', client);

      await screen.findByText(/Workspace access:/i);
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /leave workspace/i }));
      const dialog = screen.getByRole('dialog', { name: /confirm.*leave|leave.*confirm/i });
      await user.click(within(dialog).getByRole('button', { name: /confirm|leave/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(outcome);
      if (code !== 'workspace_access_denied') expect(document.body).not.toHaveTextContent(reason);
      expect(leaveWorkspace.mock.calls).toEqual([
        [
          {
            requestId: expect.any(String),
            workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            ...{ expectedRevision: 17 },
          },
        ],
      ]);
      await Promise.resolve();
      expect(leaveWorkspace).toHaveBeenCalledTimes(1);
      expect(methods.listWorkspaceMembers.mock.calls).toEqual([
        [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
        [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      ]);
      expect(methods.listWorkspaceInvitations.mock.calls).toEqual([
        [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
        [{ workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' }],
      ]);
      expectAuthorizedWorkspaceIds(queryClient, [
        'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
      ]);
      expectNoRetainedInviteEmail(queryClient, guards);
    }
  );
});

/** Observes the shared admission query without starting a second protected read. */
function AdmissionRefetchProbe() {
  const admission = useAccountAdmission({ enabled: false });
  return <p>{admission.isFetching ? 'admission refetching' : 'admission idle'}</p>;
}

/** Product child whose own state must survive an admission refetch. */
function StatefulAdmissionChild() {
  const [mark, setMark] = useState('before-refetch');
  return (
    <main aria-label="Stateful product">
      <p>{mark}</p>
      <button type="button" onClick={() => setMark('kept-across-refetch')}>
        Keep state
      </button>
    </main>
  );
}

/** Renders the account boundary around one child and an outside refetch probe. */
function renderAdmissionBoundary(client: CoreClient, child: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <AdmissionRefetchProbe />
        <AccountBoundary>{child}</AccountBoundary>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...view, queryClient };
}

/** The account-focus refetch: leave the page, then return while the query is stale. */
function returnToAccountPage() {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
}

describe('account admission background refetch', () => {
  afterEach(() => {
    focusManager.setFocused(true);
  });

  it('keeps a shown product and its state mounted while a focus refetch is in flight', async () => {
    const refetch = deferred<typeof PRODUCT_WORKSPACES>();
    const listAuthorizedWorkspaces = vi
      .fn()
      .mockResolvedValueOnce(PRODUCT_WORKSPACES)
      .mockReturnValueOnce(refetch.promise);
    const { client } = makeClient({ listAuthorizedWorkspaces });
    renderAdmissionBoundary(client, <StatefulAdmissionChild />);
    const user = userEvent.setup();

    await screen.findByRole('main', { name: 'Stateful product' });
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Keep state' }));
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
    returnToAccountPage();

    await waitFor(() => expect(screen.getByText('admission refetching')).toBeInTheDocument());
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(screen.getByRole('main', { name: 'Stateful product' })).toBeInTheDocument();
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();

    refetch.resolve(PRODUCT_WORKSPACES);
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
  });

  it('opens the account gate when a focus refetch returns typed unauthenticated, without the checking frame during that read', async () => {
    const refetch = deferred<typeof PRODUCT_WORKSPACES>();
    const listAuthorizedWorkspaces = vi
      .fn()
      .mockResolvedValueOnce(PRODUCT_WORKSPACES)
      .mockReturnValueOnce(refetch.promise)
      .mockRejectedValue(AUTH_REQUIRED());
    const { client } = makeClient({ listAuthorizedWorkspaces });
    renderAdmissionBoundary(client, <StatefulAdmissionChild />);
    const user = userEvent.setup();

    await screen.findByRole('main', { name: 'Stateful product' });
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Keep state' }));
    returnToAccountPage();

    await waitFor(() => expect(screen.getByText('admission refetching')).toBeInTheDocument());
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();

    refetch.reject(AUTH_REQUIRED());
    await screen.findByRole('form', { name: /account access/i });
    expect(screen.queryByRole('main', { name: 'Stateful product' })).not.toBeInTheDocument();
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the admitted page when the next account read returns an untyped 401', async () => {
    const refetch = deferred<typeof PRODUCT_WORKSPACES>();
    const list = vi
      .fn()
      .mockResolvedValueOnce(PRODUCT_WORKSPACES)
      .mockReturnValueOnce(refetch.promise);
    const { client } = makeClient({ listAuthorizedWorkspaces: list });
    renderAdmissionBoundary(client, <StatefulAdmissionChild />);
    await userEvent.click(await screen.findByRole('button', { name: 'Keep state' }));
    returnToAccountPage();
    await screen.findByText('admission refetching');
    refetch.reject(new ApiCallError(401, 'Unauthorized'));
    await screen.findByText('admission idle');
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
  });

  it('shows the retryable failure when Core refuses a focus refetch for another reason, without the checking frame during that read', async () => {
    const refetch = deferred<typeof PRODUCT_WORKSPACES>();
    const failure = new ApiCallError(403, 'Not authorized', { code: 'forbidden' });
    const listAuthorizedWorkspaces = vi
      .fn()
      .mockResolvedValueOnce(PRODUCT_WORKSPACES)
      .mockReturnValueOnce(refetch.promise);
    const { client } = makeClient({ listAuthorizedWorkspaces });
    renderAdmissionBoundary(client, <StatefulAdmissionChild />);

    await screen.findByRole('main', { name: 'Stateful product' });
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    returnToAccountPage();

    await waitFor(() => expect(screen.getByText('admission refetching')).toBeInTheDocument());
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(screen.getByRole('main', { name: 'Stateful product' })).toBeInTheDocument();

    refetch.reject(failure);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t check account access/i);
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeEnabled();
    expect(screen.queryByRole('main', { name: 'Stateful product' })).not.toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
  });

  it('keeps a shown product and its state while the connection is lost, and goes on when it is back', async () => {
    const lost = new TypeError('Failed to fetch');
    const listAuthorizedWorkspaces = vi.fn().mockResolvedValue(PRODUCT_WORKSPACES);
    const { client, forbidden } = makeClient({ listAuthorizedWorkspaces });
    renderAdmissionBoundary(
      client,
      <>
        <DisconnectedBanner />
        <StatefulAdmissionChild />
      </>
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Keep state' }));
    await waitFor(() => expect(forbidden.meta).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    expect(screen.queryByText('Offline')).not.toBeInTheDocument();

    listAuthorizedWorkspaces.mockRejectedValue(lost);
    forbidden.meta.mockRejectedValue(lost);
    returnToAccountPage();
    // The probe of the connection tries twice before it says so.
    const offline = await screen.findByText('Offline', undefined, { timeout: 5_000 });
    const banner = within(offline.closest('[role="status"]') as HTMLElement);
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /account access/i })).not.toBeInTheDocument();

    listAuthorizedWorkspaces.mockResolvedValue(PRODUCT_WORKSPACES);
    forbidden.meta.mockResolvedValue({});
    const checks = listAuthorizedWorkspaces.mock.calls.length;
    await user.click(banner.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('Offline')).not.toBeInTheDocument());
    // The account is checked again before the page goes on.
    await waitFor(() => expect(listAuthorizedWorkspaces.mock.calls.length).toBeGreaterThan(checks));
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps typed sign-in input mounted while a focus refetch of the account gate is in flight', async () => {
    const refetch = deferred<typeof PRODUCT_WORKSPACES>();
    const listAuthorizedWorkspaces = vi
      .fn()
      .mockRejectedValueOnce(AUTH_REQUIRED())
      .mockReturnValueOnce(refetch.promise);
    const { client } = makeClient({ listAuthorizedWorkspaces });
    renderAdmissionBoundary(client, <StatefulAdmissionChild />);
    const user = userEvent.setup();

    await screen.findByRole('form', { name: /account access/i });
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    const email = screen.getByRole('textbox', { name: /^email$/i });
    await user.type(email, 'kept@example.test');
    returnToAccountPage();

    await waitFor(() => expect(screen.getByText('admission refetching')).toBeInTheDocument());
    expect(listAuthorizedWorkspaces).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
    expect(email).toHaveValue('kept@example.test');

    refetch.reject(AUTH_REQUIRED());
    await waitFor(() => expect(screen.getByText('admission idle')).toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: /^email$/i })).toHaveValue('kept@example.test');
    expect(screen.queryByRole('main', { name: 'Stateful product' })).not.toBeInTheDocument();
    expect(screen.queryByText(/checking account access/i)).not.toBeInTheDocument();
  });
});

function DraftPage({
  capture,
  browser,
}: {
  capture: (visit: AccountVisit) => void;
  browser?: boolean;
}) {
  const visit = useAccountVisit();
  if (browser) visit.connect(async () => PRODUCT_WORKSPACES.items[0].ownerUserId);
  capture(visit);
  return (
    <AccountBoundary>
      <Composer />
      {!browser && <ChangeAccount operation="signOut" />}
    </AccountBoundary>
  );
}

function pageWithDraft(browser = true, operations: ClientOverrides['operations'] = {}) {
  let visit!: AccountVisit;
  const { client, listAuthorizedWorkspaces } = makeClient({
    operations,
    signOut: vi.fn().mockResolvedValue({ success: true }),
  });
  render(
    <CoreClientProvider client={client} queryClient={new QueryClient()}>
      <DraftPage
        browser={browser}
        capture={(current) => {
          visit = current;
        }}
      />
    </CoreClientProvider>
  );
  return {
    client,
    listAuthorizedWorkspaces,
    get visit() {
      return visit;
    },
  };
}

/** Browser storage in another tab is visible before its storage event is delivered. */
function otherTabAccount() {
  const userId = PRODUCT_WORKSPACES.items[0].ownerUserId;
  const confirmed = JSON.stringify({ userId });
  let marker: string | null = confirmed;
  const original = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    return key === 'openkit-account' ? marker : original.call(this, key);
  });
  const announce = () =>
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'openkit-account', newValue: marker })
      );
    });
  return {
    start() {
      marker = JSON.stringify({
        userId,
        pending: { id: 'another-tab', until: Date.now() + 10_000, phase: 'change' },
      });
      announce();
    },
    samePerson() {
      marker = confirmed;
      announce();
    },
    switchTo(next: string) {
      marker = JSON.stringify({ userId: next });
    },
    signOut(event: boolean) {
      marker = null;
      if (event) announce();
    },
  };
}

describe('one account per visit', () => {
  it.each([true, false])(
    'checks who returned even while the workspace read is fresh (initial caller known: %s)',
    async (known) => {
      const caller = vi.fn();
      if (!known) caller.mockRejectedValueOnce(new TypeError('Offline'));
      caller.mockResolvedValue({ userId: 'next', credential: { kind: 'local' } });
      const list = vi
        .fn()
        .mockResolvedValueOnce(known ? PRODUCT_WORKSPACES : { items: [] })
        .mockRejectedValue(AUTH_REQUIRED());
      const { client } = makeClient({
        operations: { 'caller.read': caller },
        listAuthorizedWorkspaces: list,
      });
      const queries = new QueryClient({
        defaultOptions: { queries: { staleTime: 5000, retry: false } },
      });
      render(
        <CoreClientProvider client={client} queryClient={queries}>
          <AccountBoundary>
            <StatefulAdmissionChild />
          </AccountBoundary>
        </CoreClientProvider>
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Keep state' }));
      expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
      expect(list).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await screen.findByRole('form', { name: /account access/i });
      expect(screen.queryByText('kept-across-refetch')).toBeNull();
    }
  );

  it('a cancelled check leaves the next request available', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(PRODUCT_WORKSPACES)
      .mockReturnValueOnce(deferred<unknown>().promise)
      .mockResolvedValue(PRODUCT_WORKSPACES);
    const { client } = makeClient({ listAuthorizedWorkspaces: list });
    const { queryClient } = renderAdmissionBoundary(client, <StatefulAdmissionChild />);
    await userEvent.click(await screen.findByRole('button', { name: 'Keep state' }));
    returnToAccountPage();
    await screen.findByText('admission refetching');
    await act(() => queryClient.cancelQueries());
    await act(() => queryClient.refetchQueries({ type: 'active' }));
    await screen.findByText('admission idle');
    expect(list).toHaveBeenCalledTimes(3);
    expect(screen.getByText('kept-across-refetch')).toBeInTheDocument();
  });

  it('keeps the draft until Core confirms the end of the sign-in', async () => {
    const page = pageWithDraft(false);
    const message = await screen.findByRole('textbox', { name: 'Message' });
    await userEvent.type(message, 'For later');
    page.listAuthorizedWorkspaces.mockRejectedValue(AUTH_REQUIRED());
    const refuse = (body: object) =>
      page.visit.bindFetch(async () => Response.json(body, { status: 401 }))(
        '/api/app/operations/caller.read'
      );
    const code = 'core.auth.unauthenticated';
    await act(async () => {
      await refuse({ code });
    });
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('For later');
    await act(async () => {
      await refuse({ protocolVersion: '1', code, message: 'Sign in.' });
    });
    await screen.findByRole('form', { name: /account access/i });
    expect(screen.queryByDisplayValue('For later')).toBeNull();
  });

  it('keeps the current person’s browser choices when another tab wakes', async () => {
    const other = otherTabAccount();
    const page = pageWithDraft();
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'For later');
    const previousSelection = useWorkspaceStore.getState().setCurrentWorkspaceId;
    const previousPreference = renderHook(useNotifyOnCompletion);
    const setPreference = previousPreference.result.current[1];
    previousPreference.unmount();
    const next = 'usr_00000000-0000-7108-840f-833c46c69723';
    page.listAuthorizedWorkspaces.mockResolvedValue({
      items: [{ ...PRODUCT_WORKSPACES.items[0], ownerUserId: next }],
    });
    other.switchTo(next);
    const workspace = 'ws_00000000-0000-7b10-9af8-12fd37a880e1';
    useWorkspaceStore.getState().setCurrentWorkspaceId(workspace);
    writeNotifyOnCompletion(true);
    expect(claimCrossTabToast('current-turn')).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.queryByDisplayValue('For later')).toBeNull());
    await screen.findByRole('textbox', { name: 'Message' });
    previousSelection(null);
    setPreference(false);
    await useWorkspaceStore.persist.rehydrate();
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(workspace);
    expect(readNotifyOnCompletion()).toBe(true);
    expect(claimCrossTabToast('current-turn')).toBe(false);
  });

  it('distinguishes a local refusal from a write that left the browser', async () => {
    const submit = vi.fn();
    const page = pageWithDraft(false, { 'conversation.submit': submit });
    await screen.findByRole('button', { name: 'signOut' });
    const visit = page.visit;
    const reply = deferred<Response>();
    const send = vi.fn(() => reply.promise);
    const transport = visit.bindFetch(send);
    const write = () =>
      transport('/api/app/operations/conversation.submit', { method: 'POST' }).catch(
        (error) => error
      );
    const first = write();
    page.listAuthorizedWorkspaces.mockRejectedValue(AUTH_REQUIRED());
    await userEvent.click(screen.getByRole('button', { name: 'signOut' }));
    await screen.findByRole('form', { name: /account access/i });
    const refused = await write();
    expect(send).toHaveBeenCalledTimes(1);
    const changes = sentChanges(page.client);
    const press = (threadId: string) =>
      changes.send({
        key: threadId,
        operation: 'conversation.submit',
        result: 'none',
        words: 'Send',
        input: {
          workspaceId: PRODUCT_WORKSPACES.items[0].workspace.id,
          threadId,
          targetRef: 'internal-role:assistant',
          input: 'First message',
          artifactRefs: [],
        },
      });
    submit.mockRejectedValueOnce(refused);
    expect(await press(allocateEntityId('th'))).toMatchObject({
      phase: 'refused',
      reason: 'Request not sent. Check which account is signed in and try again.',
    });

    const threadId = allocateEntityId('th');
    submit.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(refused);
    expect((await press(threadId))?.phase).toBe('unknown');
    const pending = structuredClone(submit.mock.calls[1]!);
    expect(pending[0].requestId).toEqual(expect.any(String));
    expect(await changes.repeat(changes.get(threadId)!)).toMatchObject({
      phase: 'unknown',
      requestId: pending[0].requestId,
    });
    expect(submit.mock.calls[2]).toEqual(pending);

    reply.resolve(Response.json({}));
    const sent = await first;
    submit.mockRejectedValueOnce(sent);
    expect((await press(allocateEntityId('th')))?.phase).toBe('unknown');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a sign-in by the same person in another tab keeps this visit open', async () => {
    const other = otherTabAccount();
    const page = pageWithDraft();
    const user = userEvent.setup();
    const message = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(message, 'For later');
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    const file = new File(['local'], 'notes.txt', { type: 'text/plain' });
    await user.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
    const remove = await screen.findByRole('button', { name: 'Remove file notes.txt' });
    const send = vi.fn(async () => Response.json({}));
    const write = page.visit.bindFetch(send);
    other.start();
    expect(message).toHaveValue('For later');
    expect(remove).toBeInTheDocument();
    await expect(
      write('/api/app/operations/conversation.submit', { method: 'POST' })
    ).rejects.toMatchObject({ status: 412 });
    expect(send).not.toHaveBeenCalled();
    const before = page.listAuthorizedWorkspaces.mock.calls.length;
    other.samePerson();
    await waitFor(() =>
      expect(page.listAuthorizedWorkspaces.mock.calls.length).toBeGreaterThan(before)
    );
    await write('/api/app/operations/conversation.submit', { method: 'POST' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('For later');
    expect(screen.getByRole('button', { name: 'Remove file notes.txt' })).toBe(remove);
  });

  it.each(['storage event', 'wake'] as const)(
    'starts a fresh page after another tab signs out on %s',
    async (event) => {
      const other = otherTabAccount();
      const page = pageWithDraft();
      await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'For later');
      page.listAuthorizedWorkspaces.mockRejectedValue(AUTH_REQUIRED());
      other.signOut(event === 'storage event');
      if (event === 'wake')
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
      await screen.findByRole('form', { name: /account access/i });
      expect(screen.queryByDisplayValue('For later')).toBeNull();
    }
  );
});

it.each([
  ['revision_conflict', 'This invitation changed. Reload it.'],
  ['invitation_not_pending', 'This invitation ended. Ask for a new one.'],
])('reloads My invitations without repeating the decision after %s', async (code, reason) => {
  const acceptWorkspaceInvitation = vi.fn().mockRejectedValue(await coreFailure(409, code, reason));
  const listMyWorkspaceInvitations = vi
    .fn()
    .mockResolvedValueOnce({ items: [PENDING_INVITATION, OTHER_PENDING_INVITATION] })
    .mockResolvedValue({
      items: [
        {
          ...PENDING_INVITATION,
          effectiveStatus: 'revoked',
          revision: 91,
          revokedAt: MEMBER_UPDATED_AT,
        },
        OTHER_PENDING_INVITATION,
      ],
    });
  const { client } = makeSharingClient({
    authorizedWorkspaces: { items: [] },
    coreWorkspaces: [],
    methods: { acceptWorkspaceInvitation, listMyWorkspaceInvitations },
  });
  renderApp('/settings/account', client);
  const invitations = within(await screen.findByRole('region', { name: 'My invitations' }));
  const first = new RegExp(PENDING_INVITATION.workspaceId);
  const other = new RegExp(OTHER_PENDING_INVITATION.workspaceId);
  const before = (await invitations.findByRole('row', { name: other })).textContent;
  const user = userEvent.setup();
  await user.click(
    await revealRowAction(user, await invitations.findByRole('row', { name: first }), /^accept/i)
  );
  const dialog = screen.queryByRole('dialog', { name: /confirm/i });
  if (dialog) await user.click(within(dialog).getByRole('button', { name: /confirm/i }));
  expect(await invitations.findByRole('alert')).toHaveTextContent(
    code === 'revision_conflict' ? 'This record changed. Check the latest version.' : reason
  );
  if (code === 'revision_conflict') expect(document.body).not.toHaveTextContent(reason);
  await waitFor(() =>
    expect(invitations.getByRole('row', { name: first })).toHaveTextContent(/revoked/i)
  );
  await expectNoRowAction(user, invitations.getByRole('row', { name: first }), /accept|decline/i);
  expect(invitations.getAllByRole('row')).toHaveLength(2);
  expect(invitations.getByRole('row', { name: other }).textContent).toBe(before);
  expect(listMyWorkspaceInvitations).toHaveBeenCalledTimes(2);
  expect(acceptWorkspaceInvitation).toHaveBeenCalledTimes(1);
});
