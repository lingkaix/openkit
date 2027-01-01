import {
  ApplyAdministrationConfigurationRequestSchema,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { chatKeys, useComposerWorkerEnvironments } from '../chat/data';
import { timelineFixture } from '../chat/timeline/tw4fix2-fixture';
import { useWorkspaceStore } from '../workspace-store';
import { AdministrationScreen } from './AdministrationScreen';

const TIMESTAMP = '2026-09-10T00:00:00.000Z';
const PROJECT = {
  id: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
  name: 'Project Atlas',
  kind: 'general',
  status: 'active',
  counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
const QUICK_CHAT = {
  ...PROJECT,
  id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
  name: 'Quick Chat',
  kind: 'personal',
};
const SECOND_PROJECT = {
  ...PROJECT,
  id: 'ws_00000000-0000-768f-80f6-8bbf108cc9a9',
  name: 'Project Borealis',
};
const STORAGE_REF = 'wst_00000000-0000-7000-8000-000000000001';
const CONFIG_REVISION = `sha256:${'c'.repeat(64)}`;
const TARGET_GENERATION = `sha256:${'a'.repeat(64)}`;
const OTHER_TARGET_GENERATION = `sha256:${'1'.repeat(64)}`;
const ENVIRONMENT = {
  attachmentGeneration: 1,
  contributors: [],
  createdAt: TIMESTAMP,
  layout: {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/tmp/openkit-bootstrap',
    platform: { architecture: 'arm64', os: 'linux' },
    targets: [{ target: '/workspace' }, { target: '/sandbox' }],
  },
  layoutDigest: `sha256:${'b'.repeat(64)}`,
  revision: 2,
  state: 'idle' as const,
  storageRef: STORAGE_REF,
  updatedAt: TIMESTAMP,
  workspaceId: PROJECT.id,
};
const ADMIN_THREAD = {
  id: 'th_00000000-0000-79b7-9009-e76cfeceddee',
  owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
  name: 'Administration',
  preview: 'Administration',
  status: 'active',
  entryPath: 'administration',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
const RESOLVED_CANDIDATE = {
  artifactId: 'ar_00000000-0000-7fd1-9bc1-cf5509dbe80c',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'d'.repeat(64)}`,
};
const AUTHORED_CANDIDATE = {
  artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'e'.repeat(64)}`,
};
const configurationReview = {
  expectedRevision: CONFIG_REVISION,
  targetGeneration: TARGET_GENERATION,
  dependencies: [],
};
const CANDIDATE_PAYLOAD = {
  affectedStorage: [{ storageRef: STORAGE_REF, expectedRevision: 2 }],
  authoredCandidate: AUTHORED_CANDIDATE,
  configuration: configurationReview,
  image: {
    digest: `sha256:${'f'.repeat(64)}`,
    environmentDefaults: {
      classification: 'unadmitted',
      defaultsDigest: `sha256:${'e'.repeat(64)}`,
      names: ['LANG', 'PUBLIC_SETTING'],
    },
    platform: { architecture: 'arm64', os: 'linux' },
    storageLayout: {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      targets: [{ target: '/workspace' }, { target: '/sandbox' }],
    },
  },
  kind: 'worker-environment-resolved-candidate',
  replaceNow: {
    prompt: 'Continue the implementation with the prepared environment.',
    threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
    workspaceId: PROJECT.id,
  },
  schemaVersion: 1,
  target: { agentId: 'codex', kind: 'agent' },
} as const;
const CANDIDATE_ITEM = {
  id: 'it_00000000-0000-7689-b82f-01221681dc60',
  owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
  threadId: ADMIN_THREAD.id,
  turnId: 'tu_00000000-0000-72c5-a55e-00fc996645c0',
  status: 'completed',
  type: 'artifact-reference',
  artifactId: RESOLVED_CANDIDATE.artifactId,
  artifactVersion: RESOLVED_CANDIDATE.artifactVersion,
  lastMutationRequestId: 'req_prepare',
  title: 'Resolved Worker environment candidate',
  summary: 'Prepared.',
  createdAt: TIMESTAMP,
  completedAt: TIMESTAMP,
} as const;
const CANDIDATE_ARTIFACT = {
  id: RESOLVED_CANDIDATE.artifactId,
  workspaceId: QUICK_CHAT.id,
  threadId: ADMIN_THREAD.id,
  turnId: 'tu_00000000-0000-72c5-a55e-00fc996645c0',
  kind: 'report',
  title: CANDIDATE_ITEM.title,
  status: 'ready',
  summary: 'Prepared.',
  version: RESOLVED_CANDIDATE.artifactVersion,
  content: { format: 'json', body: JSON.stringify(CANDIDATE_PAYLOAD) },
  contentDigest: RESOLVED_CANDIDATE.contentDigest,
  lastMutationRequestId: CANDIDATE_ITEM.lastMutationRequestId,
  origin: {
    kind: 'turn-output',
    threadId: ADMIN_THREAD.id,
    turnId: 'tu_00000000-0000-72c5-a55e-00fc996645c0',
    requestId: CANDIDATE_ITEM.lastMutationRequestId,
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
} as const;
const AUTHORED_PAYLOAD = {
  affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
  configuration: CANDIDATE_PAYLOAD.configuration,
  declaration: {
    kind: 'reference',
    pullPolicy: 'never',
    ref: `sha256:${'f'.repeat(64)}`,
  },
  kind: 'worker-environment-authored-candidate',
  replaceNow: CANDIDATE_PAYLOAD.replaceNow,
  schemaVersion: 1,
  target: CANDIDATE_PAYLOAD.target,
} as const;
const AUTHORED_ITEM = {
  ...CANDIDATE_ITEM,
  id: 'it_00000000-0000-78aa-951f-75d06afdf490',
  artifactId: AUTHORED_CANDIDATE.artifactId,
  artifactVersion: AUTHORED_CANDIDATE.artifactVersion,
  title: 'Authored Worker environment candidate',
} as const;
const AUTHORED_ARTIFACT = {
  ...CANDIDATE_ARTIFACT,
  id: AUTHORED_CANDIDATE.artifactId,
  title: AUTHORED_ITEM.title,
  version: AUTHORED_CANDIDATE.artifactVersion,
  content: { format: 'json', body: JSON.stringify(AUTHORED_PAYLOAD) },
  contentDigest: AUTHORED_CANDIDATE.contentDigest,
} as const;
const CONFIG_CANDIDATE = {
  artifactId: 'ar_00000000-0000-7d2f-9722-dc8c6c8b7d8d',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'9'.repeat(64)}`,
};
const CONFIG_PAYLOAD = {
  after: { displayName: 'OpenAI production', models: ['gpt-4'] },
  before: { displayName: 'OpenAI', models: ['gpt-4'] },
  changes: { displayName: 'OpenAI production' },
  command: 'administration.configuration.apply',
  expectedRevision: CONFIG_REVISION,
  kind: 'administration-configuration-candidate',
  operation: 'update',
  restartRequired: true,
  targetFamily: 'provider',
  targetId: 'openai',
} as const;
const CONFIG_ITEM = {
  ...CANDIDATE_ITEM,
  id: 'it_00000000-0000-7307-b89c-75e106cc2198',
  artifactId: CONFIG_CANDIDATE.artifactId,
  artifactVersion: CONFIG_CANDIDATE.artifactVersion,
  title: 'Administration configuration candidate',
} as const;
const CONFIG_ARTIFACT = {
  ...CANDIDATE_ARTIFACT,
  id: CONFIG_CANDIDATE.artifactId,
  title: CONFIG_ITEM.title,
  version: CONFIG_CANDIDATE.artifactVersion,
  content: { format: 'json', body: JSON.stringify(CONFIG_PAYLOAD) },
  contentDigest: CONFIG_CANDIDATE.contentDigest,
} as const;
const CONFIG_CANDIDATE_B = {
  artifactId: 'ar_00000000-0000-7a84-81f2-ce90862c4c99',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'6'.repeat(64)}`,
};
const CONFIG_ITEM_B = {
  ...CONFIG_ITEM,
  id: 'it_00000000-0000-77d6-9a59-1bea0423d91c',
  artifactId: CONFIG_CANDIDATE_B.artifactId,
  artifactVersion: CONFIG_CANDIDATE_B.artifactVersion,
} as const;
const CONFIG_ARTIFACT_B = {
  ...CONFIG_ARTIFACT,
  id: CONFIG_CANDIDATE_B.artifactId,
  content: {
    format: 'json',
    body: JSON.stringify({
      ...CONFIG_PAYLOAD,
      after: { displayName: 'OpenAI staging', models: ['gpt-4'] },
      changes: { displayName: 'OpenAI staging' },
    }),
  },
  contentDigest: CONFIG_CANDIDATE_B.contentDigest,
} as const;
const CONFIG_OUTCOME = {
  candidate: CONFIG_CANDIDATE,
  persisted: true,
  reload: 'failed' as const,
  restartRequired: true,
  revision: `sha256:${'8'.repeat(64)}`,
};
const CONFIG_OUTCOME_ITEM = {
  ...CONFIG_ITEM,
  id: 'it_00000000-0000-7d8d-a2f5-aebe8ce41dea',
  artifactId: 'ar_00000000-0000-7ccf-84a5-55f6c4fa16ff',
  title: 'Administration configuration result',
} as const;
const CONFIG_OUTCOME_ARTIFACT = {
  ...CONFIG_ARTIFACT,
  id: CONFIG_OUTCOME_ITEM.artifactId,
  title: CONFIG_OUTCOME_ITEM.title,
  content: { format: 'json', body: JSON.stringify(CONFIG_OUTCOME) },
  contentDigest: `sha256:${'7'.repeat(64)}`,
} as const;

function makeClient(
  app: Partial<CoreClient['app'] & CoreClient['operations']> = {},
  core: Partial<CoreClient['core'] & CoreClient['operations']> = {},
  operations: Partial<CoreClient['operations']> = {}
): CoreClient {
  return {
    app: { ...app },
    auth: {
      email: {
        getSession: vi
          .fn()
          .mockResolvedValue({ user: { id: 'usr_00000000-0000-7000-8000-000000000001' } }),
      },
    },
    core: {
      meta: vi.fn().mockResolvedValue({}),
      ...core,
    },
    operations: {
      'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: true }),
      ...app,
      'config.list': vi.fn().mockResolvedValue({
        targetGeneration: `sha256:${'0'.repeat(64)}`,
        items: [],
      }),
      'config.read': vi.fn(),
      ...operations,
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'thread.read': vi
        .fn()
        .mockImplementation(
          ({ workspaceId, threadId }: { workspaceId: string; threadId?: string }) =>
            Promise.resolve({
              id: threadId,
              owner: { kind: 'workspace', workspaceId: workspaceId },
              name: 'Administration',
              preview: 'Administration',
              status: 'active',
              entryPath: 'administration',
              createdAt: TIMESTAMP,
              updatedAt: TIMESTAMP,
            })
        ),
      'thread.items': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.resources': vi.fn().mockResolvedValue({
        knowledge: [],
        skills: [],
        agents: [],
        models: [],
      }),
      ...core,
      ...app,
      'workspace.list': vi
        .fn()
        .mockResolvedValueOnce({
          items: [PROJECT, SECOND_PROJECT, QUICK_CHAT].map((workspace) => ({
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
          core['workspace.list'] ??
            app['workspace.list'] ??
            vi.fn().mockResolvedValue({
              items: [PROJECT, SECOND_PROJECT, QUICK_CHAT].map((workspace) => ({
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
      'administration.configuration-apply': app['administration.configuration-apply'] ?? vi.fn(),
      'worker-environment.list':
        app['worker-environment.list'] ??
        vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    },
  } as unknown as CoreClient;
}

/** Observes the destination of the Administration Open action. */
function LocationProbe() {
  return <output aria-label="Current path">{useLocation().pathname}</output>;
}

/** What the composer of a conversation offers under Sandbox. */
function SandboxesOfTheComposer() {
  const { items, onBrowse, status } = useComposerWorkerEnvironments(PROJECT.id, null);
  return (
    <>
      <button type="button" onClick={onBrowse}>
        Sandboxes
      </button>
      {status === 'ready' ? (
        <p>Offered: {items.map(({ storageRef }) => storageRef).join(', ') || 'none'}</p>
      ) : null}
    </>
  );
}

function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  initialEntry = '/'
) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <LocationProbe />
          <AdministrationScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { queryClient, ...view };
}

function administrationThread(id: string, updatedAt: string, entryPath = 'administration') {
  return { ...ADMIN_THREAD, entryPath, id, updatedAt };
}

/** The screen reads exactly one administration destination. */
async function expectAdministrationDestination(
  items: ReturnType<typeof administrationThread>[],
  threadId: string,
  initialEntry = '/'
) {
  const client = makeClient({}, { 'thread.list': vi.fn().mockResolvedValue({ items }) });
  renderScreen(client, undefined, initialEntry);
  await waitFor(() =>
    expect(client.operations['thread.read']).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      threadId,
    })
  );
  expect(
    vi
      .mocked(client.operations['thread.read'])
      .mock.calls.every(
        ([input]) => input.workspaceId === QUICK_CHAT.id && input.threadId === threadId
      )
  ).toBe(true);
}

beforeEach(() => {
  useWorkspaceStore.setState({ currentWorkspaceId: PROJECT.id, selectionUserKey: null });
});

describe('Administration', () => {
  it('lists other owners separately and opens their Workspace into the selected state', async () => {
    const user = userEvent.setup();
    const foreignQuickChat = {
      ...QUICK_CHAT,
      id: 'ws_00000000-0000-7f9c-aa14-53566c621405',
      name: 'Other Quick Chat',
    };
    const client = makeClient();
    vi.mocked(client.operations['workspace.list'])
      .mockReset()
      .mockResolvedValue({
        items: [foreignQuickChat, PROJECT, QUICK_CHAT].map((workspace) => ({
          membershipStatus: workspace.id === foreignQuickChat.id ? null : 'active',
          accessCause: 'administrator',
          workspace,
          ownerUserId:
            workspace.id === foreignQuickChat.id
              ? 'usr_00000000-0000-73d4-904a-d4c4b905df7c'
              : 'usr_00000000-0000-7000-8000-000000000001',
          isOwner: workspace.id !== foreignQuickChat.id,
          registryRevision: 1,
          membershipRevision: workspace.id === foreignQuickChat.id ? null : 1,
        })),
      } as Awaited<ReturnType<CoreClient['operations']['workspace.list']>>);
    renderScreen(client);

    const others = await screen.findByRole('region', { name: 'Other workspaces' });
    expect(others).toHaveTextContent(foreignQuickChat.name);
    // Only the Workspace of another person is there.
    expect(within(others).getAllByRole('button')).toHaveLength(1);
    await waitFor(() =>
      expect(client.operations['thread.list']).toHaveBeenCalledWith({ workspaceId: QUICK_CHAT.id })
    );
    expect(client.operations['thread.list']).not.toHaveBeenCalledWith({
      workspaceId: foreignQuickChat.id,
    });
    await user.click(
      within(others).getByRole('button', {
        name: `Open ${foreignQuickChat.name} (${foreignQuickChat.id}) owned by usr_00000000-0000-73d4-904a-d4c4b905df7c`,
      })
    );
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(foreignQuickChat.id);
    expect(screen.getByLabelText('Current path')).toHaveTextContent('/new');
  });

  it('waits for ownership discovery before reading the private Quick Chat', async () => {
    const client = makeClient();
    const foreignQuickChat = {
      ...QUICK_CHAT,
      id: 'ws_00000000-0000-7f9c-aa14-53566c621405',
      name: 'Other Quick Chat',
    };
    const result = {
      items: [foreignQuickChat, QUICK_CHAT].map((workspace) => ({
        membershipStatus: workspace.id === foreignQuickChat.id ? null : 'active',
        accessCause: 'administrator',
        workspace,
        ownerUserId:
          workspace.id === foreignQuickChat.id
            ? 'usr_00000000-0000-73d4-904a-d4c4b905df7c'
            : 'usr_00000000-0000-7000-8000-000000000001',
        isOwner: workspace.id !== foreignQuickChat.id,
        registryRevision: 1,
        membershipRevision: workspace.id === foreignQuickChat.id ? null : 1,
      })),
    } as Awaited<ReturnType<CoreClient['operations']['workspace.list']>>;
    let resolveSummaries!: (value: typeof result) => void;
    const pendingSummaries = new Promise<typeof result>((resolve) => {
      resolveSummaries = resolve;
    });
    vi.mocked(client.operations['workspace.list'])
      .mockReset()
      .mockReturnValueOnce(pendingSummaries)
      .mockResolvedValue(result);
    renderScreen(client);
    await waitFor(() => expect(client.operations['workspace.list']).toHaveBeenCalledTimes(1));
    expect(client.operations['thread.list']).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().selectionUserKey).toBeNull();
    await act(async () => resolveSummaries(result));
    await waitFor(() =>
      expect(client.operations['thread.list']).toHaveBeenCalledWith({ workspaceId: QUICK_CHAT.id })
    );
    expect(client.operations['thread.list']).not.toHaveBeenCalledWith({
      workspaceId: foreignQuickChat.id,
    });
    expect(useWorkspaceStore.getState().selectionUserKey).toBe(QUICK_CHAT.id);
  });

  it('keeps an existing administration conversation visible while the first dashboard read is still in flight', async () => {
    const fixture = timelineFixture(
      'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
      'th_00000000-0000-79b7-9009-e76cfeceddee'
    );
    const turnId = 'tu_00000000-0000-7e13-bcb6-acb21b36a45c';
    const timeline = fixture.page([
      fixture.run(1, turnId, [
        fixture.detail(
          fixture.message(turnId, 'Keep this administration message while the dashboard loads.')
        ),
      ]),
    ]);
    let releaseDashboard = () => {};
    const dashboardReady = new Promise<void>((resolve) => {
      releaseDashboard = resolve;
    });
    const getThreadDashboard = vi.fn().mockImplementation(() =>
      dashboardReady.then(() => ({
        turns: [{ id: turnId, status: 'completed', items: [] }],
      }))
    );
    renderScreen(
      makeClient(
        { 'thread.dashboard': getThreadDashboard },
        {
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
          'thread.timeline': vi.fn().mockResolvedValue(timeline),
          'thread.read-state': vi
            .fn()
            .mockResolvedValue({ scope: 'window', readItemIds: [], unreadItemIds: [] }),
        }
      )
    );
    expect(
      await screen.findByText('Keep this administration message while the dashboard loads.')
    ).toBeVisible();
    expect(screen.queryByText('No administration messages yet')).not.toBeInTheDocument();
    await act(async () => {
      releaseDashboard();
    });
    expect(
      await screen.findByText('Keep this administration message while the dashboard loads.')
    ).toBeVisible();
    expect(screen.queryByText('No administration messages yet')).not.toBeInTheDocument();
  });

  it('uses the private administration entry and continues its returned Thread', async () => {
    const user = userEvent.setup();
    const submitAdministrationConversation = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'answered',
        explanation: 'Prepared.',
        turn: { id: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575' },
        item: { id: 'it_00000000-0000-729d-88c1-c54b390585b6' },
        handoff: null,
        originatingWorkspaceId: QUICK_CHAT.id,
        originatingThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
        receivingWorkspaceId: QUICK_CHAT.id,
        receivingThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
        targetRef: 'assistant',
        logicalModelId: null,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        explanation: 'Inspected.',
        turn: { id: 'tu_00000000-0000-70b8-9470-71bee14fa908' },
        item: { id: 'it_00000000-0000-7a7b-bd48-f59a99f30f6f' },
        handoff: null,
        originatingWorkspaceId: QUICK_CHAT.id,
        originatingThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
        receivingWorkspaceId: QUICK_CHAT.id,
        receivingThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
        targetRef: 'assistant',
        logicalModelId: null,
      });
    const client = makeClient({
      'administration.conversation-submit': submitAdministrationConversation,
    });
    renderScreen(client);

    expect(await screen.findByText('Target Workspace: Project Atlas')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Administration message'), 'Prepare the worker image.');
    await user.click(screen.getByRole('button', { name: 'Send to administration' }));
    await waitFor(() => expect(submitAdministrationConversation).toHaveBeenCalledTimes(1));
    expect(submitAdministrationConversation.mock.calls[0]?.[0]).not.toHaveProperty('threadId');

    await user.type(screen.getByLabelText('Administration message'), 'Check its status.');
    await user.click(screen.getByRole('button', { name: 'Send to administration' }));
    await waitFor(() => expect(submitAdministrationConversation).toHaveBeenCalledTimes(2));
    expect(submitAdministrationConversation.mock.calls[1]?.[0]).toMatchObject({
      input: 'Check its status.',
      threadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
    });
  });

  it('continues the newest administration Thread by code-unit timestamp order', async () => {
    const older = administrationThread(
      'th_00000000-0000-7000-8000-000000000011',
      '2026-09-09T00:00:00.000Z'
    );
    const newer = administrationThread(
      'th_00000000-0000-7000-8000-000000000022',
      '2026-09-11T00:00:00.000Z'
    );
    const conversation = administrationThread(
      'th_00000000-0000-7000-8000-000000000033',
      '2026-09-12T00:00:00.000Z',
      'conversation'
    );
    await expectAdministrationDestination([older, conversation, newer], newer.id);
  });

  it('selects the same administration Thread when updatedAt values are equal', async () => {
    const updatedAt = '2026-09-10T00:00:00.000Z';
    const low = administrationThread('th_00000000-0000-7000-8000-000000000041', updatedAt);
    const high = administrationThread('th_00000000-0000-7000-8000-000000000042', updatedAt);
    await expectAdministrationDestination([high, low], low.id);
    cleanup();
    await expectAdministrationDestination([low, high], low.id);
  });

  it('keeps an explicit threadId ahead of the newest administration Thread', async () => {
    const older = administrationThread(
      'th_00000000-0000-7000-8000-000000000051',
      '2026-09-09T00:00:00.000Z'
    );
    const newer = administrationThread(
      'th_00000000-0000-7000-8000-000000000052',
      '2026-09-11T00:00:00.000Z'
    );
    await expectAdministrationDestination([newer, older], older.id, `/?threadId=${older.id}`);
  });

  it('fails closed when the signed-in session has no usable administrator authority', async () => {
    const client = makeClient({
      'credential.list': vi
        .fn()
        .mockRejectedValue(
          new ApiCallError(403, 'Server-admin authority is required.', { code: 'forbidden' })
        ),
    });
    renderScreen(client);

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Administration message')).not.toBeInTheDocument();
    expect(client.operations['worker-environment.list']).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
  });

  it('clears inspected status and reads the newly selected global Workspace', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({
          items: workspaceId === PROJECT.id ? [ENVIRONMENT] : [],
          nextCursor: null,
        })
      );
    const getWorkerEnvironmentStatus = vi.fn().mockResolvedValue({
      environment: ENVIRONMENT,
      storage: {
        attachment: null,
        capacity: { availableBytes: 4_000, totalBytes: 8_000 },
        layoutDigest: ENVIRONMENT.layoutDigest,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        state: 'available',
        storageRef: STORAGE_REF,
        targets: ENVIRONMENT.layout.targets.map(({ target }, index) => ({
          initialized: true,
          target,
          volumeRef: `volume_${index}`,
        })),
      },
    });
    const client = makeClient({
      'worker-environment.list': listWorkerEnvironments,
      'worker-environment.status': getWorkerEnvironmentStatus,
    });
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Refresh status' }));
    expect(await screen.findByText('No current attachment.')).toBeInTheDocument();

    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(SECOND_PROJECT.id));

    expect(await screen.findByText('Target Workspace: Project Borealis')).toBeInTheDocument();
    await waitFor(() =>
      expect(listWorkerEnvironments).toHaveBeenCalledWith({
        workspaceId: SECOND_PROJECT.id,
        ...{ limit: 100 },
      })
    );
    expect(screen.queryByText('No current attachment.')).not.toBeInTheDocument();
  });

  it('retains marked Sandbox host capacity after a failed inspection refresh', async () => {
    const user = userEvent.setup();
    const hostStatus = {
      environment: ENVIRONMENT,
      storage: {
        attachment: null,
        capacity: { availableBytes: 4_000, totalBytes: 8_000 },
        layoutDigest: ENVIRONMENT.layoutDigest,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        state: 'available' as const,
        storageRef: STORAGE_REF,
        targets: [],
      },
    };
    const getWorkerEnvironmentStatus = vi
      .fn()
      .mockResolvedValueOnce(hostStatus)
      .mockRejectedValueOnce(new ApiCallError(500, 'private-host-canary'));
    const client = makeClient({
      'worker-environment.list': vi
        .fn()
        .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
      'worker-environment.status': getWorkerEnvironmentStatus,
    });
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Refresh status' }));
    expect(await screen.findByText('Available capacity 4K byte of 8K byte.')).toBeInTheDocument();
    expect(screen.getByText('Fresh')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refresh status' }));
    expect(await screen.findByText("Couldn't inspect that environment.")).toBeInTheDocument();
    expect(screen.getByText('Available capacity 4K byte of 8K byte.')).toBeInTheDocument();
    expect(screen.getByText('Retained')).toBeInTheDocument();
    expect(screen.queryByText(/private-host-canary/)).not.toBeInTheDocument();
  });

  it.each([401, 403])(
    'hides a retained Sandbox inspection after a %s refresh denial',
    async (status) => {
      const user = userEvent.setup();
      const hostStatus = {
        environment: ENVIRONMENT,
        storage: {
          attachment: null,
          capacity: { availableBytes: 4_000, totalBytes: 8_000 },
          layoutDigest: ENVIRONMENT.layoutDigest,
          scopeDigest: `sha256:${'c'.repeat(64)}`,
          state: 'available' as const,
          storageRef: STORAGE_REF,
          targets: [],
        },
      };
      const getWorkerEnvironmentStatus = vi
        .fn()
        .mockResolvedValueOnce(hostStatus)
        .mockRejectedValueOnce(new ApiCallError(status, 'private-host-denial'));
      const client = makeClient({
        'worker-environment.list': vi
          .fn()
          .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
        'worker-environment.status': getWorkerEnvironmentStatus,
      });
      renderScreen(client);

      await user.click(await screen.findByRole('button', { name: 'Refresh status' }));
      expect(await screen.findByText('Available capacity 4K byte of 8K byte.')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Refresh status' }));

      expect(
        await screen.findByText(/Access denied\. Sandbox status stays hidden/)
      ).toBeInTheDocument();
      expect(screen.queryByText('Available capacity 4K byte of 8K byte.')).not.toBeInTheDocument();
      expect(screen.queryByText(/Observed at/)).not.toBeInTheDocument();
      expect(screen.queryByText(/private-host-denial/)).not.toBeInTheDocument();
    }
  );

  it('states an unknown host result and offers inspection instead of replaying an effect', async () => {
    const user = userEvent.setup();
    const getWorkerEnvironmentStatus = vi.fn().mockResolvedValue({
      environment: { ...ENVIRONMENT, state: 'unknown' },
      storage: {
        attachment: null,
        capacity: { availableBytes: 0, totalBytes: 0 },
        layoutDigest: null,
        scopeDigest: null,
        state: 'unknown',
        storageRef: STORAGE_REF,
        targets: [],
      },
    });
    const client = makeClient({
      'worker-environment.list': vi
        .fn()
        .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
      'worker-environment.status': getWorkerEnvironmentStatus,
    });
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Refresh status' }));

    expect(
      await screen.findByText(
        'The host result is unknown. Inspect again before requesting another effect.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(getWorkerEnvironmentStatus).toHaveBeenCalledTimes(1);
  });

  it('labels Core association and Host storage separately when they differ', async () => {
    const user = userEvent.setup();
    const listed = { ...ENVIRONMENT, revision: 4, state: 'idle' as const };
    const purgeWorkerEnvironment = vi.fn();
    const activateWorkerEnvironment = vi.fn();
    const getWorkerEnvironmentStatus = vi.fn().mockResolvedValue({
      environment: { ...listed, revision: 5, state: 'attached' },
      storage: {
        attachment: null,
        capacity: { availableBytes: 4_000, totalBytes: 8_000 },
        layoutDigest: ENVIRONMENT.layoutDigest,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        state: 'available',
        storageRef: STORAGE_REF,
        targets: ENVIRONMENT.layout.targets.map(({ target }, index) => ({
          initialized: true,
          target,
          volumeRef: `volume_${index}`,
        })),
      },
    });
    const client = makeClient({
      'worker-environment.activate': activateWorkerEnvironment,
      'worker-environment.status': getWorkerEnvironmentStatus,
      'worker-environment.list': vi.fn().mockResolvedValue({ items: [listed], nextCursor: null }),
      'worker-environment.purge': purgeWorkerEnvironment,
    });
    renderScreen(client);

    expect(await screen.findByText('idle')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh status' }));

    expect(await screen.findByText('Core association')).toBeInTheDocument();
    expect(screen.getByText('revision 5')).toBeInTheDocument();
    expect(screen.getByText('attached')).toBeInTheDocument();
    expect(screen.getByText('idle')).toBeInTheDocument();
    expect(screen.getByText('Host storage')).toBeInTheDocument();
    expect(screen.getByText('available')).toBeInTheDocument();
    expect(screen.getByText('No current attachment.')).toBeInTheDocument();
    expect(
      screen.getByText('Host availability alone does not authorize reuse.')
    ).toBeInTheDocument();
    expect(getWorkerEnvironmentStatus).toHaveBeenCalledTimes(1);
    expect(getWorkerEnvironmentStatus).toHaveBeenCalledWith({
      workspaceId: PROJECT.id,
      storageRef: STORAGE_REF,
    });
    expect(purgeWorkerEnvironment).not.toHaveBeenCalled();
    expect(activateWorkerEnvironment).not.toHaveBeenCalled();
  });

  it('binds explicit deletion to the displayed revision and fences an unknown result', async () => {
    const user = userEvent.setup();
    const purgeWorkerEnvironment = vi.fn().mockResolvedValue({
      environment: { ...ENVIRONMENT, state: 'unknown' },
      outcome: 'unknown',
      requestId: 'req_purge',
      storageRef: STORAGE_REF,
    });
    const getWorkerEnvironmentStatus = vi.fn().mockResolvedValue({
      environment: ENVIRONMENT,
      storage: {
        attachment: null,
        capacity: { availableBytes: 4_000, totalBytes: 8_000 },
        layoutDigest: ENVIRONMENT.layoutDigest,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        state: 'available',
        storageRef: STORAGE_REF,
        targets: [],
      },
    });
    const client = makeClient({
      'worker-environment.status': getWorkerEnvironmentStatus,
      'worker-environment.list': vi
        .fn()
        .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
      'worker-environment.purge': purgeWorkerEnvironment,
    });
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete this Sandbox?' })).toBeInTheDocument();
    expect(screen.getByText(`Sandbox ${STORAGE_REF} at revision 2`)).toBeInTheDocument();
    expect(screen.getByText('Retained targets: /workspace, /sandbox')).toBeInTheDocument();
    expect(purgeWorkerEnvironment).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete environment' }));

    await waitFor(() => expect(purgeWorkerEnvironment).toHaveBeenCalledTimes(1));
    expect(purgeWorkerEnvironment).toHaveBeenCalledWith({
      workspaceId: PROJECT.id,
      ...{
        confirmation: `purge-worker-environment:${STORAGE_REF}:2`,
        expectedRevision: 2,
        requestId: expect.any(String),
        storageRef: STORAGE_REF,
      },
    });
    expect(
      await screen.findByText(
        'Deletion result unknown. Refresh status before requesting another deletion.'
      )
    ).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(getWorkerEnvironmentStatus).not.toHaveBeenCalled();

    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(SECOND_PROJECT.id));
    expect(await screen.findByText('Target Workspace: Project Borealis')).toBeInTheDocument();
    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(PROJECT.id));
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled());
    expect(getWorkerEnvironmentStatus).toHaveBeenCalledTimes(1);
    expect(purgeWorkerEnvironment).toHaveBeenCalledTimes(1);
  });

  it('offers the current Sandboxes after leaving Administration during deletion', async () => {
    const user = userEvent.setup();
    const reading = deferred<void>();
    const deleting = deferred<void>();
    const page = { items: [ENVIRONMENT], nextCursor: null };
    const list = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockImplementationOnce(async () => {
        await reading.promise;
        return page;
      })
      .mockResolvedValue({ items: [], nextCursor: null });
    const purge = vi.fn(async () => {
      await deleting.promise;
      return {
        environment: null,
        outcome: 'purged' as const,
        requestId: 'req_purge',
        storageRef: STORAGE_REF,
      };
    });
    const client = makeClient({
      'worker-environment.list': list,
      'worker-environment.purge': purge,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: false } },
    });
    const administration = renderScreen(client, queryClient);
    await screen.findByRole('button', { name: 'Delete' });
    const refresh = queryClient.refetchQueries({
      queryKey: chatKeys.workerEnvironments(PROJECT.id),
      exact: true,
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete environment' }));
    await waitFor(() => expect(purge).toHaveBeenCalledOnce());
    administration.unmount();
    await act(async () => deleting.resolve());
    await act(async () => {
      reading.resolve();
      await refresh;
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <SandboxesOfTheComposer />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Sandboxes' }));
    expect(await screen.findByText('Offered: none')).toBeVisible();
  });

  it('does not offer a deleted Sandbox to the next message', async () => {
    const user = userEvent.setup();
    let items: (typeof ENVIRONMENT)[] = [ENVIRONMENT];
    const client = makeClient({
      'worker-environment.list': vi.fn(async () => ({ items, nextCursor: null })),
      'worker-environment.purge': vi.fn(async () => {
        items = [];
        return {
          ...{ environment: null, outcome: 'purged' as const },
          ...{ requestId: 'req_purge', storageRef: STORAGE_REF },
        };
      }),
    });
    // As in the app: what was read a moment ago is shown again without a new read.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: false } },
    });
    const composer = render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <SandboxesOfTheComposer />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Sandboxes' }));
    expect(await screen.findByText(`Offered: ${STORAGE_REF}`)).toBeInTheDocument();
    composer.unmount();

    const administration = renderScreen(client, queryClient);
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete environment' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull());
    administration.unmount();

    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <SandboxesOfTheComposer />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Sandboxes' }));
    expect(await screen.findByText('Offered: none')).toBeInTheDocument();
  });

  it.each([
    ['unknown', false],
    ['unchanged', false],
    ['empty', false],
    ['empty', true],
  ] as const)(
    'shows the activation outcome with %s storage and configuration-established=%s',
    async (disposition, established) => {
      const candidatePayload =
        disposition === 'empty'
          ? {
              ...CANDIDATE_PAYLOAD,
              affectedStorage: [],
              replaceNow: null,
            }
          : CANDIDATE_PAYLOAD;
      const authoredPayload = {
        ...AUTHORED_PAYLOAD,
        affectedStorage: candidatePayload.affectedStorage,
        replaceNow: candidatePayload.replaceNow,
      };
      const user = userEvent.setup();
      const getWorkerEnvironmentStatus = vi.fn();
      const activateWorkerEnvironment = vi.fn().mockImplementation((input: { requestId: string }) =>
        Promise.resolve({
          affected:
            disposition === 'empty'
              ? []
              : [
                  {
                    ...candidatePayload.affectedStorage[0],
                    disposition,
                  },
                ],
          configuration: established ? { revision: CONFIG_REVISION } : null,
          replaceNow: candidatePayload.replaceNow,
          requestId: input.requestId,
          resolvedCandidate: RESOLVED_CANDIDATE,
          target: CANDIDATE_PAYLOAD.target,
        })
      );
      const client = makeClient(
        {
          'worker-environment.activate': activateWorkerEnvironment,
          'worker-environment.status': getWorkerEnvironmentStatus,
          'worker-environment.list': vi
            .fn()
            .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
        },
        {
          'artifact.read': vi
            .fn()
            .mockImplementation(
              ({
                workspaceId: _workspaceId,
                artifactId,
              }: Parameters<CoreClient['operations']['artifact.read']>[0]) =>
                Promise.resolve(
                  artifactId === AUTHORED_CANDIDATE.artifactId
                    ? {
                        ...AUTHORED_ARTIFACT,
                        content: { format: 'json', body: JSON.stringify(authoredPayload) },
                      }
                    : {
                        ...CANDIDATE_ARTIFACT,
                        content: { format: 'json', body: JSON.stringify(candidatePayload) },
                      }
                )
            ),
          'thread.items': vi.fn().mockResolvedValue({ items: [AUTHORED_ITEM, CANDIDATE_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        }
      );
      renderScreen(client);

      expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Recover result' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Review activation' }));
      expect(
        screen.getByRole('dialog', { name: 'Activate prepared candidate?' })
      ).toBeInTheDocument();
      expect(
        screen.getAllByText(
          `Resolved Artifact ${RESOLVED_CANDIDATE.artifactId} v1 · ${RESOLVED_CANDIDATE.contentDigest}`
        )
      ).not.toHaveLength(0);
      expect(screen.getAllByText(`Configuration revision ${CONFIG_REVISION}`)).not.toHaveLength(0);
      expect(screen.getAllByText(`Target generation ${TARGET_GENERATION}`)).not.toHaveLength(0);
      expect(screen.getAllByText('Persistent targets: /workspace, /sandbox')).not.toHaveLength(0);
      expect(
        screen.getAllByText(
          `Environment defaults ${CANDIDATE_PAYLOAD.image.environmentDefaults.defaultsDigest}`
        )
      ).not.toHaveLength(0);
      expect(screen.getAllByText('Default names: LANG, PUBLIC_SETTING')).not.toHaveLength(0);
      expect(screen.getAllByText('Default values apply only to this activation.')).not.toHaveLength(
        0
      );
      expect(activateWorkerEnvironment).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Activate candidate' }));
      await waitFor(() => expect(activateWorkerEnvironment).toHaveBeenCalledTimes(1));
      const binding = {
        affectedStorage: candidatePayload.affectedStorage,
        configuration: candidatePayload.configuration,
        replaceNow: candidatePayload.replaceNow,
        resolvedCandidate: RESOLVED_CANDIDATE,
        image: CANDIDATE_PAYLOAD.image,
        target: CANDIDATE_PAYLOAD.target,
      };
      expect(activateWorkerEnvironment).toHaveBeenCalledWith({
        affectedStorage: binding.affectedStorage,
        configuration: binding.configuration,
        replaceNow: binding.replaceNow,
        resolvedCandidate: binding.resolvedCandidate,
        target: binding.target,
        confirmation: workerEnvironmentActivationConfirmation(binding),
        requestId: expect.any(String),
      });
      expect(
        await screen.findByRole(established ? 'status' : 'alert', {
          name: 'Activation command result',
        })
      ).toBeInTheDocument();
      const incompleteMessage =
        'Activation is incomplete or includes an unknown host result. Inspect the exact configuration and environment status, then prepare a fresh candidate.';
      if (established) {
        expect(screen.queryByText(incompleteMessage)).not.toBeInTheDocument();
      } else {
        expect(screen.getByText(incompleteMessage)).toBeInTheDocument();
      }
      expect(screen.getByRole('button', { name: 'Review activation' })).toBeDisabled();
      expect(getWorkerEnvironmentStatus).not.toHaveBeenCalled();
      expect(activateWorkerEnvironment).toHaveBeenCalledTimes(1);

      if (disposition === 'empty') return;

      act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(SECOND_PROJECT.id));
      expect(await screen.findByText('Target Workspace: Project Borealis')).toBeInTheDocument();
      expect(
        await screen.findByText('Prepared replacement targets another Workspace')
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Review activation' })).not.toBeInTheDocument();
      act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(PROJECT.id));
      expect(await screen.findByRole('button', { name: 'Review activation' })).toBeDisabled();
      expect(activateWorkerEnvironment).toHaveBeenCalledTimes(1);
    }
  );

  it('prepares from the exact published Agent manifest without a Workspace-scoped target', async () => {
    const user = userEvent.setup();
    const turnId = 'tu_00000000-0000-71df-9e29-90f5b5578e47';
    // The accepted preparation returns only a handle; the result arrives through the
    // authorized turn.read observation of its causation Turn.
    let acceptedRequestId: string | undefined;
    const prepareWorkerEnvironment = vi.fn().mockImplementation((input) => {
      acceptedRequestId = input.requestId;
      return Promise.resolve({ turnId, workspaceId: QUICK_CHAT.id });
    });
    const readTurn = vi.fn().mockImplementation((input) =>
      Promise.resolve({
        completedAt: TIMESTAMP,
        configVersion: null,
        contextPackageDigest: null,
        durationMs: null,
        error: null,
        id: input.turnId,
        items: [],
        owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
        preparation: {
          result: {
            affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
            activationConfirmation: workerEnvironmentActivationConfirmation({
              affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
              configuration: {
                expectedRevision: CONFIG_REVISION,
                targetGeneration: TARGET_GENERATION,
                dependencies: [],
              },
              replaceNow: {
                prompt: 'Continue from the retained files with the prepared environment.',
                threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
                workspaceId: PROJECT.id,
              },
              resolvedCandidate: RESOLVED_CANDIDATE,
              image: CANDIDATE_PAYLOAD.image,
              target: { agentId: 'codex', kind: 'agent' },
            }),
            authoredCandidate: AUTHORED_CANDIDATE,
            configuration: {
              expectedRevision: CONFIG_REVISION,
              targetGeneration: TARGET_GENERATION,
              dependencies: [],
            },
            image: CANDIDATE_PAYLOAD.image,
            preparedAt: TIMESTAMP,
            replaceNow: {
              prompt: 'Continue from the retained files with the prepared environment.',
              threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
              workspaceId: PROJECT.id,
            },
            requestId: acceptedRequestId,
            resolvedCandidate: RESOLVED_CANDIDATE,
            target: { agentId: 'codex', kind: 'agent' },
          },
          state: 'resolved',
        },
        startedAt: TIMESTAMP,
        status: 'completed',
        threadId: input.threadId,
        triggerActor: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
      })
    );
    const client = makeClient(
      { 'worker-environment.prepare': prepareWorkerEnvironment, 'turn.read': readTurn },
      {
        'thread.list': vi.fn().mockImplementation(({ workspaceId }) =>
          Promise.resolve({
            items:
              workspaceId === QUICK_CHAT.id
                ? [ADMIN_THREAD]
                : [
                    {
                      ...ADMIN_THREAD,
                      entryPath: 'conversation',
                      id: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
                      name: 'Project implementation',
                      owner: { kind: 'workspace', workspaceId: PROJECT.id },
                    },
                  ],
          })
        ),
      },
      {
        'config.read': vi.fn().mockResolvedValue({
          key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'codex' },
          targetGeneration: TARGET_GENERATION,
          currentRevisionId: CONFIG_REVISION,
          readSet: {
            expectedRevision: CONFIG_REVISION,
            targetGeneration: TARGET_GENERATION,
            dependencies: [],
          },
          selectedRevision: {
            key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'codex' },
            revisionId: CONFIG_REVISION,
            predecessorId: null,
            documentDigest: CONFIG_REVISION,
            documentVersion: 2,
            schemaVersion: 2,
            origin: 'publication',
            removed: false,
            publishedAt: TIMESTAMP,
            decisionId: 'dec_1',
            auditEventId: 'aud_1',
            reason: null,
          },
          document: {
            schemaVersion: 2,
            id: 'codex',
            runtime: {
              image: {
                kind: 'reference',
                pullPolicy: 'never',
                ref: `sha256:${'f'.repeat(64)}`,
              },
            },
          },
        }),
        'config.list': vi.fn().mockResolvedValue({
          targetGeneration: `sha256:${'0'.repeat(64)}`,
          items: [
            {
              key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'codex' },
              revisionId: CONFIG_REVISION,
              predecessorId: null,
              documentDigest: CONFIG_REVISION,
              documentVersion: 2,
              schemaVersion: 2,
              origin: 'publication',
              removed: false,
              publishedAt: TIMESTAMP,
              decisionId: 'dec_1',
              auditEventId: 'aud_1',
              reason: null,
            },
          ],
        }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Agent codex')).toBeInTheDocument();
    expect(screen.getByText(`Target generation ${TARGET_GENERATION}`)).toBeInTheDocument();
    await user.click(screen.getByLabelText('Activation impact'));
    await user.click(screen.getByRole('option', { name: 'Replace current Thread now' }));
    await user.type(
      screen.getByLabelText('Successor Turn prompt'),
      'Continue from the retained files with the prepared environment.'
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Prepare candidate' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Prepare candidate' }));

    await waitFor(() => expect(prepareWorkerEnvironment).toHaveBeenCalledTimes(1));
    expect(prepareWorkerEnvironment).toHaveBeenCalledWith({
      administrationThreadId: ADMIN_THREAD.id,
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
        dependencies: [],
      },
      declaration: {
        kind: 'reference',
        pullPolicy: 'never',
        ref: `sha256:${'f'.repeat(64)}`,
      },
      replaceNow: {
        prompt: 'Continue from the retained files with the prepared environment.',
        threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
        workspaceId: PROJECT.id,
      },
      requestId: expect.any(String),
      target: { agentId: 'codex', kind: 'agent' },
    });
    expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review activation' }));
    const reviewDialog = screen.getByRole('dialog', { name: 'Activate prepared candidate?' });
    expect(
      within(reviewDialog).getByText(`Configuration revision ${CONFIG_REVISION}`)
    ).toBeVisible();
    expect(within(reviewDialog).getByText(`Target generation ${TARGET_GENERATION}`)).toBeVisible();
    const expectedConfirmation = workerEnvironmentActivationConfirmation({
      affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
        dependencies: [],
      },
      replaceNow: {
        prompt: 'Continue from the retained files with the prepared environment.',
        threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
        workspaceId: PROJECT.id,
      },
      resolvedCandidate: RESOLVED_CANDIDATE,
      image: CANDIDATE_PAYLOAD.image,
      target: { agentId: 'codex', kind: 'agent' },
    });
    expect(
      within(reviewDialog).getByText(`Exact confirmation: ${expectedConfirmation}`)
    ).toBeVisible();
  });

  it('fails closed when a resolved preparation returns an activationConfirmation bound to a different targetGeneration', async () => {
    const user = userEvent.setup();
    const turnId = 'tu_00000000-0000-71df-9e29-90f5b5578e48';
    let acceptedRequestId: string | undefined;
    const prepareWorkerEnvironment = vi.fn().mockImplementation((input) => {
      acceptedRequestId = input.requestId;
      return Promise.resolve({ turnId, workspaceId: QUICK_CHAT.id });
    });
    const activateWorkerEnvironment = vi.fn();
    const readTurn = vi.fn().mockImplementation((input) =>
      Promise.resolve({
        completedAt: TIMESTAMP,
        configVersion: null,
        contextPackageDigest: null,
        durationMs: null,
        error: null,
        id: input.turnId,
        items: [],
        owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
        preparation: {
          result: {
            affectedStorage: [],
            activationConfirmation: workerEnvironmentActivationConfirmation({
              affectedStorage: [],
              configuration: {
                expectedRevision: CONFIG_REVISION,
                targetGeneration: OTHER_TARGET_GENERATION,
                dependencies: [],
              },
              replaceNow: null,
              resolvedCandidate: RESOLVED_CANDIDATE,
              image: CANDIDATE_PAYLOAD.image,
              target: { agentId: 'codex', kind: 'agent' },
            }),
            authoredCandidate: AUTHORED_CANDIDATE,
            configuration: {
              expectedRevision: CONFIG_REVISION,
              targetGeneration: TARGET_GENERATION,
              dependencies: [],
            },
            image: CANDIDATE_PAYLOAD.image,
            preparedAt: TIMESTAMP,
            replaceNow: null,
            requestId: acceptedRequestId,
            resolvedCandidate: RESOLVED_CANDIDATE,
            target: { agentId: 'codex', kind: 'agent' },
          },
          state: 'resolved',
        },
        startedAt: TIMESTAMP,
        status: 'completed',
        threadId: input.threadId,
        triggerActor: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
      })
    );
    const agentSummary = {
      key: {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'agent' as const,
        instanceId: 'codex',
      },
      revisionId: CONFIG_REVISION,
      predecessorId: null,
      documentDigest: CONFIG_REVISION,
      documentVersion: 2,
      schemaVersion: 2,
      origin: 'publication' as const,
      removed: false,
      publishedAt: TIMESTAMP,
      decisionId: 'dec_1',
      auditEventId: 'aud_1',
      reason: null,
    };
    const client = makeClient(
      {
        'worker-environment.activate': activateWorkerEnvironment,
        'worker-environment.prepare': prepareWorkerEnvironment,
        'turn.read': readTurn,
      },
      { 'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }) },
      {
        'config.list': vi.fn().mockResolvedValue({
          targetGeneration: `sha256:${'0'.repeat(64)}`,
          items: [agentSummary],
        }),
        'config.read': vi.fn().mockResolvedValue({
          key: agentSummary.key,
          targetGeneration: TARGET_GENERATION,
          currentRevisionId: CONFIG_REVISION,
          readSet: {
            expectedRevision: CONFIG_REVISION,
            targetGeneration: TARGET_GENERATION,
            dependencies: [],
          },
          selectedRevision: agentSummary,
          document: {
            schemaVersion: 2,
            id: 'codex',
            runtime: { image: AUTHORED_PAYLOAD.declaration },
          },
        }),
      }
    );
    renderScreen(client);

    await screen.findByText('Agent codex');
    await user.click(screen.getByRole('button', { name: 'Prepare candidate' }));
    expect(
      await screen.findByText(
        'Preparation outcome unavailable. Could not read the preparation Turn.'
      )
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Review activation' })).not.toBeInTheDocument();
    expect(activateWorkerEnvironment).not.toHaveBeenCalled();
  });

  describe('preparing the same Worker environment again', () => {
    const secondTurnId = 'tu_00000000-0000-71df-9e29-90f5b5578e47';
    const agentSummary = {
      key: {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'agent' as const,
        instanceId: 'codex',
      },
      revisionId: CONFIG_REVISION,
      predecessorId: null,
      documentDigest: CONFIG_REVISION,
      documentVersion: 2,
      schemaVersion: 2,
      origin: 'publication' as const,
      removed: false,
      publishedAt: TIMESTAMP,
      decisionId: 'dec_1',
      auditEventId: 'aud_1',
      reason: null,
    };
    const firstTurn = {
      id: AUTHORED_ITEM.turnId,
      owner: AUTHORED_ITEM.owner,
      threadId: ADMIN_THREAD.id,
    };

    async function mount(
      readTurn: CoreClient['operations']['turn.read'],
      afterReload: boolean,
      dashboard?: CoreClient['operations']['thread.dashboard'],
      submit?: CoreClient['operations']['administration.conversation-submit']
    ) {
      const user = userEvent.setup();
      const prepare = vi.fn();
      if (!afterReload)
        prepare.mockResolvedValueOnce({ workspaceId: QUICK_CHAT.id, turnId: firstTurn.id });
      prepare.mockResolvedValue({ workspaceId: QUICK_CHAT.id, turnId: secondTurnId });
      const recover = vi.fn();
      const client = makeClient({
        'worker-environment.prepare': prepare,
        'worker-environment.recover': recover,
        'turn.read': readTurn,
        ...(dashboard ? { 'thread.dashboard': dashboard } : {}),
        ...(submit ? { 'administration.conversation-submit': submit } : {}),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        'thread.items': vi.fn().mockImplementation(async () => ({
          items: afterReload || prepare.mock.calls.length ? [AUTHORED_ITEM] : [],
        })),
        'artifact.read': vi.fn().mockImplementation(async () => ({
          ...AUTHORED_ARTIFACT,
          origin: {
            ...AUTHORED_ARTIFACT.origin,
            requestId: afterReload
              ? AUTHORED_ARTIFACT.origin.requestId
              : prepare.mock.calls[0]?.[0].requestId,
          },
          content: {
            format: 'json',
            body: JSON.stringify({ ...AUTHORED_PAYLOAD, affectedStorage: [], replaceNow: null }),
          },
        })),
        'config.list': vi.fn().mockResolvedValue({
          targetGeneration: `sha256:${'0'.repeat(64)}`,
          items: [agentSummary],
        }),
        'config.read': vi.fn().mockResolvedValue({
          key: agentSummary.key,
          targetGeneration: TARGET_GENERATION,
          currentRevisionId: CONFIG_REVISION,
          readSet: {
            expectedRevision: CONFIG_REVISION,
            targetGeneration: TARGET_GENERATION,
            dependencies: [],
          },
          selectedRevision: agentSummary,
          document: {
            schemaVersion: 2,
            id: 'codex',
            runtime: { image: AUTHORED_PAYLOAD.declaration },
          },
        }),
      });
      const { queryClient } = renderScreen(client);
      await screen.findByText('Agent codex');
      return { user, prepare, recover, queryClient };
    }

    async function start(readTurn: CoreClient['operations']['turn.read']) {
      const { user, prepare, recover } = await mount(readTurn, false);
      const button = screen.getByRole('button', { name: 'Prepare candidate' });
      await waitFor(() => expect(button).toBeEnabled());
      await user.click(button);
      await waitFor(() => expect(readTurn).toHaveBeenCalled());
      return { user, prepare, recover };
    }

    it.each(['failed', 'recovery-required'])(
      'starts one new request after a %s Turn',
      async (state) => {
        const summary = `The Worker image could not be prepared: ${state}.`;
        const readTurn = vi.fn().mockImplementation(async ({ turnId }) =>
          turnId === firstTurn.id
            ? {
                ...firstTurn,
                status: 'failed',
                error: { message: 'Retained message', presentation: { summary } },
                preparation:
                  state === 'failed' ? { state } : { state, authoredCandidate: AUTHORED_CANDIDATE },
              }
            : { ...firstTurn, id: turnId, status: 'running', preparation: { state: 'pending' } }
        );
        const { user, prepare, recover } = await start(readTurn);
        if (state === 'recovery-required')
          await screen.findByText('Authored candidate needs recovery');
        expect(await screen.findByText(summary)).toBeVisible();
        const again = screen.getByRole('button', { name: 'Prepare again' });
        await waitFor(() => expect(again).toBeEnabled());
        await user.dblClick(again);
        await waitFor(() =>
          expect(readTurn).toHaveBeenCalledWith({
            threadId: ADMIN_THREAD.id,
            turnId: secondTurnId,
            workspaceId: QUICK_CHAT.id,
          })
        );
        expect(prepare).toHaveBeenCalledTimes(2);
        const [first, next] = prepare.mock.calls.map(([request]) => request);
        expect(next.requestId).toEqual(expect.any(String));
        expect(next.requestId).not.toBe(first.requestId);
        expect(next).toEqual({ ...first, requestId: next.requestId });
        expect(recover).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled();
        expect(screen.queryByText(summary)).not.toBeInTheDocument();
      }
    );

    const lostHost = {
      ...firstTurn,
      status: 'failed',
      error: { presentation: { summary: 'The original Host disconnected.' } },
      preparation: { state: 'recovery-required', authoredCandidate: AUTHORED_CANDIDATE },
    };

    it.each(['failed', 'recovery-required'])(
      'reads a stored %s Turn on a fresh page',
      async (state) => {
        const readTurn = vi
          .fn()
          .mockImplementation(async ({ turnId }) =>
            turnId === firstTurn.id
              ? { ...lostHost, preparation: state === 'failed' ? { state } : lostHost.preparation }
              : { ...firstTurn, id: turnId, status: 'running', preparation: { state: 'pending' } }
          );
        const { user, prepare, recover } = await mount(readTurn, true);
        await screen.findByText(lostHost.error.presentation.summary);
        expect(readTurn).toHaveBeenCalledWith({
          workspaceId: QUICK_CHAT.id,
          threadId: ADMIN_THREAD.id,
          turnId: AUTHORED_ARTIFACT.origin.turnId,
        });
        const again = screen.getByRole('button', { name: 'Prepare again' });
        await waitFor(() => expect(again).toBeEnabled());
        await user.click(again);
        await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
        expect(prepare).toHaveBeenCalledWith({
          administrationThreadId: ADMIN_THREAD.id,
          configuration: AUTHORED_PAYLOAD.configuration,
          declaration: AUTHORED_PAYLOAD.declaration,
          replaceNow: null,
          requestId: expect.any(String),
          target: AUTHORED_PAYLOAD.target,
        });
        expect(prepare.mock.calls[0]?.[0].requestId).not.toBe(AUTHORED_ARTIFACT.origin.requestId);
        expect(recover).not.toHaveBeenCalled();
        await screen.findByRole('button', { name: 'Preparing…' });
      }
    );

    it.each([false, true])(
      'blocks preparation while another administration request runs (stored candidate: %s)',
      async (stored) => {
        const dashboard = vi.fn().mockResolvedValue({ serverTime: TIMESTAMP, turns: [] });
        const { user, prepare, recover, queryClient } = await mount(
          vi.fn().mockResolvedValue(lostHost),
          stored,
          dashboard
        );
        const actions = stored ? ['Prepare again', 'Recover result'] : ['Prepare candidate'];
        const button = (name: string) => screen.getByRole('button', { name });
        const refresh = async (status: 'running' | 'completed') => {
          dashboard.mockResolvedValue({
            serverTime: TIMESTAMP,
            turns: [{ id: secondTurnId, status, items: [] }],
          });
          await act(async () => {
            await queryClient.invalidateQueries({
              queryKey: chatKeys.dashboard(QUICK_CHAT.id, ADMIN_THREAD.id),
            });
          });
        };
        await waitFor(() => {
          for (const name of actions) expect(button(name)).toBeEnabled();
        });
        await refresh('running');
        const reason =
          'A request is running in this conversation. Wait for it to finish before sending another.';
        expect(await screen.findByText(reason)).toBeVisible();
        for (const name of actions) {
          expect(button(name)).toBeDisabled();
          expect(button(name)).toHaveAccessibleDescription(reason);
          await user.click(button(name));
        }
        expect(prepare).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        expect(screen.queryByText(/Preparation outcome unavailable/)).not.toBeInTheDocument();
        await refresh('completed');
        await waitFor(() => {
          expect(screen.queryByText(reason)).not.toBeInTheDocument();
          for (const name of actions) expect(button(name)).toBeEnabled();
        });
      }
    );

    it('waits for the first dashboard without claiming that a request is running', async () => {
      let finish!: () => void;
      const dashboard = vi.fn().mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve({ serverTime: TIMESTAMP, turns: [] });
        })
      );
      const { prepare } = await mount(vi.fn(), false, dashboard);
      await waitFor(() => expect(dashboard).toHaveBeenCalled());
      const action = screen.getByRole('button', { name: 'Prepare candidate' });
      expect(action).toBeDisabled();
      expect(
        screen.queryByText(/A request is running in this conversation/)
      ).not.toBeInTheDocument();
      expect(prepare).not.toHaveBeenCalled();
      await act(async () => finish());
      await waitFor(() => expect(action).toBeEnabled());
    });

    it.each([false, true])(
      'holds preparation from submit through the dashboard handoff (stored candidate: %s)',
      async (stored) => {
        let accept!: () => void;
        let observe!: () => void;
        const turn = { id: secondTurnId, status: 'running', items: [] };
        const submit = vi.fn().mockReturnValue(
          new Promise((resolve) => {
            accept = () =>
              resolve({
                outcome: 'accepted',
                receivingWorkspaceId: QUICK_CHAT.id,
                receivingThreadId: ADMIN_THREAD.id,
                turn,
              });
          })
        );
        const dashboard = vi
          .fn()
          .mockResolvedValueOnce({
            serverTime: TIMESTAMP,
            turns: [{ ...firstTurn, status: 'completed', items: [] }],
          })
          .mockReturnValue(
            new Promise((resolve) => {
              observe = () => resolve({ serverTime: TIMESTAMP, turns: [turn] });
            })
          );
        const { user, prepare, recover, queryClient } = await mount(
          vi.fn().mockResolvedValue(lostHost),
          stored,
          dashboard,
          submit
        );
        const actions = stored ? ['Prepare again', 'Recover result'] : ['Prepare candidate'];
        const button = (name: string) => screen.getByRole('button', { name });
        const reason =
          'A request is running in this conversation. Wait for it to finish before sending another.';
        function expectWaiting() {
          for (const name of actions) {
            expect(button(name)).toBeDisabled();
            expect(button(name)).toHaveAccessibleDescription(reason);
          }
        }
        await user.type(
          await screen.findByLabelText('Administration message'),
          'Inspect the server.'
        );
        await waitFor(() => {
          for (const name of actions) expect(button(name)).toBeEnabled();
        });
        await user.click(button('Send to administration'));
        await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
        expectWaiting();
        await act(async () => accept());
        await waitFor(() => expect(dashboard).toHaveBeenCalledTimes(2));
        expectWaiting();
        await act(async () => observe());
        await waitFor(() => expect(queryClient.isMutating()).toBe(0));
        expectWaiting();
        expect(prepare).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
      }
    );

    it.each(['prepare', 'recover'])(
      'reserves both actions on the first %s press before React renders',
      async (first) => {
        const readTurn = vi.fn().mockResolvedValue(lostHost);
        const { prepare, recover } = await start(readTurn);
        const again = await screen.findByRole('button', { name: 'Prepare again' });
        const recovery = await screen.findByRole('button', { name: 'Recover result' });
        await waitFor(() => {
          expect(again).toBeEnabled();
          expect(recovery).toBeEnabled();
        });
        let refuse!: (error: Error) => void;
        const pending = new Promise<never>((_, reject) => {
          refuse = reject;
        });
        prepare.mockReturnValue(pending);
        recover.mockReturnValue(pending);
        const [action, other] = first === 'prepare' ? [again, recovery] : [recovery, again];
        await act(async () => {
          action.click();
          action.click();
          other.click();
        });
        expect(prepare).toHaveBeenCalledTimes(first === 'prepare' ? 2 : 1);
        expect(recover).toHaveBeenCalledTimes(first === 'recover' ? 1 : 0);
        expect(await screen.findByRole('button', { name: 'Preparing…' })).toBeDisabled();
        await act(async () => refuse(new Error('Request ended')));
      }
    );

    it('keeps observing a running recovery-required Turn after reload until it ends', async () => {
      let running = true;
      const readTurn = vi
        .fn()
        .mockImplementation(async () =>
          running
            ? { ...firstTurn, status: 'running', preparation: lostHost.preparation }
            : lostHost
        );
      const { prepare } = await mount(readTurn, true);
      await screen.findByText('Preparation is still running.');
      expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Recover result' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Prepare again' })).not.toBeInTheDocument();
      running = false;
      await screen.findByText(lostHost.error.presentation.summary, {}, { timeout: 3000 });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Prepare again' })).toBeEnabled()
      );
      expect(prepare).not.toHaveBeenCalled();
    });

    it.each(['unreadable', 'wrong Turn', 'wrong candidate'])(
      'blocks a new preparation on reload when the observation is %s',
      async (problem) => {
        const readTurn = vi.fn().mockImplementation(async () => {
          if (problem === 'unreadable') throw new Error('Unavailable');
          if (problem === 'wrong Turn') return { ...lostHost, id: secondTurnId };
          return {
            ...lostHost,
            preparation: { ...lostHost.preparation, authoredCandidate: RESOLVED_CANDIDATE },
          };
        });
        const { prepare, recover } = await mount(readTurn, true);
        await screen.findByText(/Preparation outcome unavailable/);
        expect(screen.getByRole('button', { name: 'Prepare candidate' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Recover result' })).toBeDisabled();
        expect(screen.queryByText(lostHost.error.presentation.summary)).not.toBeInTheDocument();
        expect(prepare).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
      }
    );

    it('keeps both actions blocked after a failed poll until a new read proves the Turn ended', async () => {
      const readTurn = vi
        .fn()
        .mockResolvedValueOnce({
          ...firstTurn,
          status: 'running',
          preparation: lostHost.preparation,
        })
        .mockRejectedValueOnce(new Error('Unavailable'))
        .mockResolvedValue(lostHost);
      const { user, prepare, recover } = await mount(readTurn, true);
      await screen.findByText('Preparation is still running.');
      const problem = await screen.findByText(
        /Preparation outcome unavailable/,
        {},
        { timeout: 3000 }
      );
      expect(screen.getByRole('button', { name: 'Prepare candidate' })).toBeDisabled();
      const recovery = screen.getByRole('button', { name: 'Recover result' });
      expect(recovery).toBeDisabled();
      await user.click(recovery);
      await user.click(
        within(problem.closest('[role="alert"]') as HTMLElement).getByRole('button', {
          name: 'Try again',
        })
      );
      await screen.findByText(lostHost.error.presentation.summary);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Prepare again' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Recover result' })).toBeEnabled();
      });
      expect(readTurn).toHaveBeenCalledTimes(3);
      expect(prepare).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
    });

    it('returns to the original Turn after Recover result fails without starting another build', async () => {
      const readTurn = vi.fn().mockResolvedValue(lostHost);
      const { user, prepare, recover } = await start(readTurn);
      recover.mockRejectedValueOnce(new Error('No result'));
      const recoverButton = await screen.findByRole('button', { name: 'Recover result' });
      await waitFor(() => expect(recoverButton).toBeEnabled());
      await user.click(recoverButton);
      await screen.findByText('Could not recover the original result.');
      expect(recover).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      await screen.findByText(lostHost.error.presentation.summary);
      const again = screen.getByRole('button', { name: 'Prepare again' });
      await waitFor(() => expect(again).toBeEnabled());
      await user.click(again);
      await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
      expect(prepare.mock.calls[1]?.[0].requestId).not.toBe(prepare.mock.calls[0]?.[0].requestId);
    });

    it('does not start a new request when the accepted Turn cannot be read', async () => {
      const readTurn = vi.fn().mockRejectedValue(new Error('Unavailable'));
      const { prepare } = await start(readTurn);
      await screen.findByText(/Preparation outcome unavailable/);
      expect(screen.queryByRole('button', { name: 'Prepare again' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Prepare candidate' })).toBeDisabled();
      expect(prepare).toHaveBeenCalledTimes(1);
    });

    it('does not treat a recovery-required observation as proof that a running Turn ended', async () => {
      const readTurn = vi.fn().mockResolvedValue({
        ...firstTurn,
        status: 'running',
        preparation: { state: 'recovery-required', authoredCandidate: AUTHORED_CANDIDATE },
      });
      const { prepare } = await start(readTurn);
      await screen.findByText('Authored candidate needs recovery');
      expect(screen.queryByRole('button', { name: 'Prepare again' })).not.toBeInTheDocument();
      expect(prepare).toHaveBeenCalledTimes(1);
    });
  });

  it('recovers only from the exact authored candidate Artifact in the private Thread', async () => {
    const user = userEvent.setup();
    const prepareWorkerEnvironment = vi.fn().mockImplementation((input) =>
      Promise.resolve({
        affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
        activationConfirmation: workerEnvironmentActivationConfirmation({
          affectedStorage: CANDIDATE_PAYLOAD.affectedStorage,
          configuration: CANDIDATE_PAYLOAD.configuration,
          replaceNow: CANDIDATE_PAYLOAD.replaceNow,
          resolvedCandidate: RESOLVED_CANDIDATE,
          image: CANDIDATE_PAYLOAD.image,
          target: CANDIDATE_PAYLOAD.target,
        }),
        authoredCandidate: AUTHORED_CANDIDATE,
        configuration: CANDIDATE_PAYLOAD.configuration,
        image: CANDIDATE_PAYLOAD.image,
        preparedAt: TIMESTAMP,
        replaceNow: CANDIDATE_PAYLOAD.replaceNow,
        requestId: input.requestId,
        resolvedCandidate: RESOLVED_CANDIDATE,
        target: CANDIDATE_PAYLOAD.target,
      })
    );
    const client = makeClient(
      { 'worker-environment.recover': prepareWorkerEnvironment },
      {
        'turn.read': vi.fn().mockResolvedValue({
          id: AUTHORED_ARTIFACT.origin.turnId,
          threadId: ADMIN_THREAD.id,
          owner: AUTHORED_ITEM.owner,
          status: 'completed',
          error: null,
        }),
        'artifact.read': vi.fn().mockResolvedValue(AUTHORED_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [AUTHORED_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Authored candidate needs recovery')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Recover result' }));

    await waitFor(() => expect(prepareWorkerEnvironment).toHaveBeenCalledTimes(1));
    expect(prepareWorkerEnvironment).toHaveBeenCalledWith({
      administrationThreadId: ADMIN_THREAD.id,
      recoverFrom: AUTHORED_CANDIDATE,
      requestId: expect.any(String),
    });
    expect(prepareWorkerEnvironment.mock.calls[0]?.[0]).not.toHaveProperty('declaration');
    expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
  });

  it('rejects a resolved candidate whose Artifact version differs from its reference Item', async () => {
    const getArtifact = vi.fn().mockResolvedValue({ ...CANDIDATE_ARTIFACT, version: 2 });
    const client = makeClient(
      {},
      {
        'artifact.read': getArtifact,
        'thread.items': vi.fn().mockResolvedValue({ items: [CANDIDATE_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await waitFor(() => expect(getArtifact).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('No environment candidate')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review activation' })).not.toBeInTheDocument();
    expect(getArtifact).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      artifactId: RESOLVED_CANDIDATE.artifactId,
    });
  });

  it('does not apply a discovered configuration candidate until the administrator confirms it', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Prepared configuration change')).toBeInTheDocument();
    expect(screen.getByText('Ready for review')).toBeInTheDocument();
    expect(screen.getAllByText('Provider openai').length).toBeGreaterThan(0);
    expect(screen.getByText(`Base revision ${CONFIG_REVISION}`)).toBeInTheDocument();
    expect(screen.getByText('Restart required')).toBeInTheDocument();
    expect(screen.getByText(/"displayName": "OpenAI",/)).toBeInTheDocument();
    expect(screen.getByText(/"displayName": "OpenAI production"/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply configuration' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/candidate id/i)).not.toBeInTheDocument();
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  it('labels a policy configuration candidate as Policy, not Gateway', async () => {
    const edit = {
      proposed: { schemaVersion: 1 as const, statements: [] },
      rationale: 'Require human review for one tool.',
    };
    const policyPayload = {
      kind: 'administration-configuration-candidate',
      targetFamily: 'policy' as const,
      targetId: 'server',
      expectedRevision: CONFIG_REVISION,
      reviewContextDigest: `sha256:${'b'.repeat(64)}`,
      originalEdit: edit,
      changes: edit,
      before: { schemaVersion: 1, statements: [] },
      after: { schemaVersion: 1, statements: [] },
      restartRequired: true,
      command: 'administration.configuration.apply',
      operation: 'update',
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'Require human review for one tool.',
        baseRevision: CONFIG_REVISION,
        proposed: { schemaVersion: 1, statements: [] },
        validation: 'valid' as const,
      },
    };
    const policyArtifact = {
      ...CONFIG_ARTIFACT,
      content: { format: 'json' as const, body: JSON.stringify(policyPayload) },
    };
    const client = makeClient(
      {},
      {
        'artifact.read': vi.fn().mockResolvedValue(policyArtifact),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Prepared configuration change')).toBeInTheDocument();
    expect(screen.getAllByText('Policy server').length).toBeGreaterThan(0);
    expect(screen.queryByText('Gateway server')).not.toBeInTheDocument();
  });

  it('shows retained Policy candidate warnings and which conversations a first Policy ends in the Apply dialog', async () => {
    const user = userEvent.setup();
    const warning = {
      code: 'mcp_tool_unobserved' as const,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      serverId: 'school-sis',
      toolName: 'delete_record',
      message:
        'MCP Tool school-sis/delete_record has not been observed in Workspace ws_00000000-0000-7000-8000-000000000001; the statement applies when a Tool with this exact name is exposed.',
    };
    const edit = {
      proposed: { schemaVersion: 1 as const, statements: [] },
      rationale: 'Prohibit one future tool.',
    };
    const policyPayload = {
      kind: 'administration-configuration-candidate',
      targetFamily: 'policy' as const,
      targetId: 'server',
      expectedRevision: CONFIG_REVISION,
      reviewContextDigest: `sha256:${'c'.repeat(64)}`,
      originalEdit: edit,
      changes: edit,
      before: { schemaVersion: 1, statements: [] },
      after: { schemaVersion: 1, statements: [] },
      restartRequired: false,
      command: 'administration.configuration.apply',
      operation: 'update',
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'Prohibit one future tool.',
        baseRevision: CONFIG_REVISION,
        proposed: { schemaVersion: 1, statements: [] },
        validation: 'valid' as const,
      },
      warnings: [warning],
      shippedDefaults: { kept: ['owner-direct'], ended: ['workspace-members', 'agent-initiated'] },
    };
    const client = makeClient(
      {},
      {
        'artifact.read': vi.fn().mockResolvedValue({
          ...CONFIG_ARTIFACT,
          content: { format: 'json' as const, body: JSON.stringify(policyPayload) },
        }),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
    const dialog = screen.getByRole('dialog', { name: 'Apply configuration?' });
    const warnings = within(dialog).getByRole('region', { name: 'Candidate warnings' });
    expect(within(warnings).getByText(warning.message)).toBeInTheDocument();
    const effect = within(dialog).getByRole('region', { name: 'Where OpenKit answers' });
    const [ended, kept] = within(effect).getAllByRole('list');
    expect(ended).toHaveTextContent('Conversations that all members of a Workspace see');
    expect(kept).toHaveTextContent('Private conversations of a person');
  });

  it('keeps an rc.8-shaped Policy candidate readable with a plain pre-update notice and no Apply action', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const warning = {
      code: 'mcp_tool_unobserved' as const,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      serverId: 'school-sis',
      toolName: 'delete_record',
      message:
        'MCP Tool school-sis/delete_record has not been observed in Workspace ws_00000000-0000-7000-8000-000000000001; the statement applies when a Tool with this exact name is exposed.',
    };
    // rc.8 named a Goal delegation by its Plan. An unrelated change carried that statement along.
    const olderDelegation = {
      kind: 'delegation',
      state: 'inactive',
      purpose: 'goal-domain',
      source: {
        planVersionId: 'plan-from-rc8',
        planDigest: `sha256:${'f'.repeat(64)}`,
        approvalRequestId: '00000000-0000-4000-8000-000000000008',
      },
    };
    const rc8Document = { schemaVersion: 1, statements: [olderDelegation] };
    // Genuine v0.2.0-rc.8 candidate shape: omits reviewContextDigest and originalEdit.
    const rc8PolicyPayload = {
      kind: 'administration-configuration-candidate',
      targetFamily: 'policy' as const,
      targetId: 'server',
      expectedRevision: CONFIG_REVISION,
      changes: {
        proposed: rc8Document,
        rationale: 'Require approval before external calls.',
      },
      before: rc8Document,
      after: rc8Document,
      restartRequired: false,
      command: 'administration.configuration.apply',
      operation: 'update',
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'Require approval before external calls.',
        baseRevision: CONFIG_REVISION,
        proposed: rc8Document,
        validation: 'valid' as const,
      },
      warnings: [warning],
      shippedDefaults: { kept: ['owner-direct'], ended: ['workspace-members', 'agent-initiated'] },
    };
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue({
          ...CONFIG_ARTIFACT,
          content: { format: 'json' as const, body: JSON.stringify(rc8PolicyPayload) },
        }),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    const { queryClient } = renderScreen(client);

    expect(await screen.findByText('Prepared configuration change')).toBeInTheDocument();
    expect(screen.getAllByText('Policy server').length).toBeGreaterThan(0);
    expect(screen.getByText(`Base revision ${CONFIG_REVISION}`)).toBeInTheDocument();
    expect(screen.getByText(warning.message)).toBeInTheDocument();
    expect(screen.getAllByText(/plan-from-rc8/)).toHaveLength(2);
    expect(
      screen.getByText(
        'This Policy change was prepared before the update and can no longer be applied. Prepare the change again.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('Ready for review')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply configuration' })).not.toBeInTheDocument();
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();

    // Access stays as decided by Core: a refresh denial hides retained older candidate facts too.
    const queryKey = ['settings', 'administration', 'thread', QUICK_CHAT.id, ADMIN_THREAD.id];
    vi.mocked(client.operations['thread.read']).mockRejectedValue(
      new ApiCallError(403, 'private-parent-denied')
    );
    await act(() => queryClient.invalidateQueries({ queryKey, exact: true }));
    await waitFor(() => expect(screen.queryAllByText('Policy server')).toHaveLength(0));
    expect(
      screen.queryByText(
        'This Policy change was prepared before the update and can no longer be applied. Prepare the change again.'
      )
    ).not.toBeInTheDocument();
  });

  it('keeps the true recorded result for an rc.8-shaped Policy candidate that was already applied', async () => {
    const rc8PolicyPayload = {
      kind: 'administration-configuration-candidate',
      targetFamily: 'policy' as const,
      targetId: 'server',
      expectedRevision: CONFIG_REVISION,
      changes: {
        proposed: { schemaVersion: 1, statements: [] },
        rationale: 'Already applied before RC9.',
      },
      before: { schemaVersion: 1, statements: [] },
      after: { schemaVersion: 1, statements: [] },
      restartRequired: false,
      command: 'administration.configuration.apply',
      operation: 'update',
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'Already applied before RC9.',
        baseRevision: CONFIG_REVISION,
        proposed: { schemaVersion: 1, statements: [] },
        validation: 'valid' as const,
      },
    };
    const appliedOutcome = {
      candidate: CONFIG_CANDIDATE,
      persisted: true,
      reload: 'applied' as const,
      restartRequired: false,
      revision: `sha256:${'d'.repeat(64)}`,
    };
    const client = makeClient(
      {},
      {
        'artifact.read': vi.fn().mockImplementation(async ({ artifactId }) =>
          artifactId === CONFIG_CANDIDATE.artifactId
            ? {
                ...CONFIG_ARTIFACT,
                content: { format: 'json' as const, body: JSON.stringify(rc8PolicyPayload) },
              }
            : {
                ...CONFIG_OUTCOME_ARTIFACT,
                content: { format: 'json' as const, body: JSON.stringify(appliedOutcome) },
              }
        ),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM, CONFIG_OUTCOME_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Prepared configuration change')).toBeInTheDocument();
    expect(screen.getByText('Applied')).toBeInTheDocument();
    expect(screen.getAllByText('Policy server').length).toBeGreaterThan(0);
    expect(screen.getByText('Configuration write persisted')).toBeInTheDocument();
    expect(screen.getByText(`Revision ${appliedOutcome.revision}`)).toBeInTheDocument();
    expect(screen.getByText('Reload applied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply configuration' })).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        'This Policy change was prepared before the update and can no longer be applied. Prepare the change again.'
      )
    ).not.toBeInTheDocument();
  });

  it('refuses a malformed current Policy candidate with only one of reviewContextDigest or originalEdit', async () => {
    const malformedPayload = {
      kind: 'administration-configuration-candidate',
      targetFamily: 'policy' as const,
      targetId: 'server',
      expectedRevision: CONFIG_REVISION,
      reviewContextDigest: `sha256:${'e'.repeat(64)}`,
      changes: {
        proposed: { schemaVersion: 1, statements: [] },
        rationale: 'Missing originalEdit should not downgrade to pre-update display.',
      },
      before: { schemaVersion: 1, statements: [] },
      after: { schemaVersion: 1, statements: [] },
      restartRequired: false,
      command: 'administration.configuration.apply',
      operation: 'update',
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'Missing originalEdit should not downgrade to pre-update display.',
        baseRevision: CONFIG_REVISION,
        proposed: { schemaVersion: 1, statements: [] },
        validation: 'valid' as const,
      },
    };
    const readArtifact = vi.fn().mockResolvedValue({
      ...CONFIG_ARTIFACT,
      content: { format: 'json' as const, body: JSON.stringify(malformedPayload) },
    });
    const client = makeClient(
      {},
      {
        'artifact.read': readArtifact,
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await waitFor(() => expect(readArtifact).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument();
  });

  it('applies the exact private Thread candidate after human review', async () => {
    const user = userEvent.setup();
    const applyAdministrationConfiguration = vi.fn().mockResolvedValue(CONFIG_OUTCOME);
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
    expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
    expect(
      screen.getAllByText(
        `Configuration Artifact ${CONFIG_CANDIDATE.artifactId} v1 · ${CONFIG_CANDIDATE.contentDigest}`
      )
    ).not.toHaveLength(0);
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Apply configuration' }));
    await waitFor(() => expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(1));
    expect(applyAdministrationConfiguration).toHaveBeenCalledWith({
      candidate: CONFIG_CANDIDATE,
      confirmation: {
        action: 'administration.configuration.apply',
        contentDigest: CONFIG_CANDIDATE.contentDigest,
      },
      requestId: expect.any(String),
    });
    expect(
      await screen.findByRole('alert', { name: 'Configuration command result' })
    ).toBeInTheDocument();
    expect(screen.getByText('Reload failed')).toBeInTheDocument();
    expect(screen.getByText('Persisted')).toBeInTheDocument();
    expect(screen.queryByText('Ready for review')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Reload did not confirm a live configuration. Inspect the persisted revision and prepare a fresh candidate; do not retry this Apply.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled();
    expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(1);

    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(SECOND_PROJECT.id));
    expect(await screen.findByText('Target Workspace: Project Borealis')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled();
    expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(1);
  });

  it('says that a refused Apply wrote nothing, and why, once Core has recorded it', async () => {
    const user = userEvent.setup();
    const reason = 'The configuration file changed since this candidate was prepared.';
    let items: Array<typeof CONFIG_ITEM | typeof CONFIG_OUTCOME_ITEM> = [CONFIG_ITEM];
    const applyAdministrationConfiguration = vi.fn().mockImplementation(async () => {
      items = [CONFIG_ITEM, CONFIG_OUTCOME_ITEM];
      throw await coreFailure(409, 'config_revision_conflict', reason);
    });
    const refused = {
      ...CONFIG_OUTCOME_ARTIFACT,
      content: {
        format: 'json' as const,
        body: JSON.stringify({
          candidate: CONFIG_CANDIDATE,
          persisted: false,
          revision: null,
          reload: 'not-attempted',
          restartRequired: false,
        }),
      },
    };
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi
          .fn()
          .mockImplementation(({ artifactId }: { artifactId: string }) =>
            Promise.resolve(
              artifactId === CONFIG_OUTCOME_ITEM.artifactId ? refused : CONFIG_ARTIFACT
            )
          ),
        'thread.items': vi.fn().mockImplementation(() => Promise.resolve({ items })),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
    await user.click(screen.getByRole('button', { name: 'Apply configuration' }));

    const result = await screen.findByRole('alert', { name: 'Configuration command result' });
    expect(result).toHaveTextContent('The configuration was not written');
    expect(result).toHaveTextContent('The configuration changed. Load it again.');
    expect(document.body).not.toHaveTextContent(reason);
    expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(1);
    expect(result).toHaveTextContent('Prepare a new candidate');
    expect(screen.getByText('Not written')).toBeInTheDocument();
    expect(screen.queryByText(/could not be confirmed/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled();
  });

  it('fences a failed Apply without a retry control', async () => {
    const user = userEvent.setup();
    const applyAdministrationConfiguration = vi
      .fn()
      .mockRejectedValue(new Error('configuration_candidate_conflict'));
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
    await user.click(screen.getByRole('button', { name: 'Apply configuration' }));

    expect(
      await screen.findByText(
        'Configuration application could not be confirmed. Inspect persistence and reload, then prepare a fresh candidate.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Apply not confirmed')).toBeInTheDocument();
    expect(screen.queryByText('Ready for review')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(1);
  });

  it('disables configuration review while disconnected without applying', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        meta: vi.fn().mockRejectedValue(new Error('down')),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Prepared configuration change')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled()
    );
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  it('reuses the exact command after a fresh render without an outcome', async () => {
    const user = userEvent.setup();
    const applyAdministrationConfiguration = vi.fn().mockRejectedValue(new Error('unknown result'));
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const view = renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
      await user.click(screen.getByRole('button', { name: 'Apply configuration' }));
      await waitFor(() =>
        expect(applyAdministrationConfiguration).toHaveBeenCalledTimes(attempt + 1)
      );
      view.unmount();
    }
    expect(applyAdministrationConfiguration.mock.calls[1]?.[0]).toEqual(
      applyAdministrationConfiguration.mock.calls[0]?.[0]
    );
    expect(
      ApplyAdministrationConfigurationRequestSchema.safeParse(
        applyAdministrationConfiguration.mock.calls[0]?.[0]
      ).success
    ).toBe(true);
  });

  it.each(['connection', 'candidate'])(
    'blocks and ignores Apply after %s read failure while the confirmation is open',
    async (failedRead) => {
      const user = userEvent.setup();
      const applyAdministrationConfiguration = vi.fn();
      let connected = true;
      const client = makeClient(
        { 'administration.configuration-apply': applyAdministrationConfiguration },
        {
          'artifact.read': vi
            .fn()
            .mockImplementation(() =>
              !connected && failedRead === 'candidate'
                ? Promise.reject(new Error('candidate unavailable'))
                : Promise.resolve(CONFIG_ARTIFACT)
            ),
          'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
          meta: vi
            .fn()
            .mockImplementation(() =>
              connected || failedRead !== 'connection'
                ? Promise.resolve({})
                : Promise.reject(new Error('down'))
            ),
        }
      );
      const { queryClient } = renderScreen(client);

      await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
      expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
      const confirmation = screen.getByRole('button', { name: 'Apply configuration' });
      connected = false;
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      if (failedRead === 'candidate') {
        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled()
        );
        expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
        expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();
        expect(confirmation).toBeDisabled();
      } else {
        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled()
        );
        await user.click(screen.getByRole('button', { name: 'Apply configuration' }));
      }
      expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
    }
  );

  it.each(['environment', 'configuration'] as const)(
    'hides the private %s candidate and its open confirmation after parent denial',
    async (kind) => {
      const activate = vi.fn();
      const apply = vi.fn();
      const client = makeClient(
        { 'worker-environment.activate': activate, 'administration.configuration-apply': apply },
        {
          'artifact.read': vi
            .fn()
            .mockResolvedValue(kind === 'environment' ? CANDIDATE_ARTIFACT : CONFIG_ARTIFACT),
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [kind === 'environment' ? CANDIDATE_ITEM : CONFIG_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        }
      );
      const { queryClient } = renderScreen(client);
      await userEvent.click(
        await screen.findByRole('button', {
          name: kind === 'environment' ? 'Review activation' : 'Review configuration',
        })
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      const candidateFacts =
        kind === 'environment'
          ? new RegExp(`Resolved Artifact ${RESOLVED_CANDIDATE.artifactId}`)
          : /"displayName": "OpenAI production"/;
      if (kind === 'environment') expect(screen.getAllByText(candidateFacts)).not.toHaveLength(0);
      const queryKey = ['settings', 'administration', 'thread', QUICK_CHAT.id, ADMIN_THREAD.id];
      vi.mocked(client.operations['thread.read']).mockRejectedValue(
        new ApiCallError(403, 'private-parent-denied')
      );
      await act(() => queryClient.invalidateQueries({ queryKey, exact: true }));
      await waitFor(() => expect(screen.queryAllByText(candidateFacts)).toHaveLength(0));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
        })
      ).toBeDisabled();
      vi.mocked(client.operations['thread.read']).mockReturnValue(new Promise<never>(() => {}));
      await act(async () => {
        void queryClient.refetchQueries({ queryKey, exact: true });
      });
      await waitFor(() =>
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching')
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.queryAllByText(candidateFacts)).toHaveLength(0);
      expect(
        screen.getByRole('button', {
          name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
        })
      ).toBeDisabled();
      expect(activate).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
      await act(() => queryClient.cancelQueries({ queryKey, exact: true }));
    }
  );

  it.each([
    { kind: 'configuration', source: 'access', state: 'pending' },
    { kind: 'environment', source: 'thread', state: 'paused' },
    { kind: 'configuration', source: 'items', state: 'paused' },
    { kind: 'environment', source: 'candidate', state: 'pending' },
  ] as const)(
    'blocks private $kind confirmation while the $source read is $state',
    async ({ kind, source, state }) => {
      const activate = vi.fn();
      const apply = vi.fn();
      const candidate = kind === 'environment' ? RESOLVED_CANDIDATE : CONFIG_CANDIDATE;
      const client = makeClient(
        { 'worker-environment.activate': activate, 'administration.configuration-apply': apply },
        {
          'artifact.read': vi
            .fn()
            .mockResolvedValue(kind === 'environment' ? CANDIDATE_ARTIFACT : CONFIG_ARTIFACT),
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [kind === 'environment' ? CANDIDATE_ITEM : CONFIG_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        }
      );
      const { queryClient } = renderScreen(client);
      await userEvent.click(
        await screen.findByRole('button', {
          name: kind === 'environment' ? 'Review activation' : 'Review configuration',
        })
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
        })
      ).toBeEnabled();
      const keys = {
        access: ['settings', 'administration', 'access'],
        thread: ['settings', 'administration', 'thread', QUICK_CHAT.id, ADMIN_THREAD.id],
        items: ['items', QUICK_CHAT.id, ADMIN_THREAD.id],
        candidate: [
          'settings',
          'administration',
          'prepared-candidate',
          QUICK_CHAT.id,
          ADMIN_THREAD.id,
          `${candidate.artifactId}:1`,
        ],
      };
      const methods = {
        access: 'credential.list',
        thread: 'thread.read',
        items: 'thread.items',
        candidate: 'artifact.read',
      } as const;
      const queryKey = keys[source];
      if (state === 'pending') {
        vi.mocked(client.operations[methods[source]]).mockReturnValue(new Promise<never>(() => {}));
      }
      try {
        if (state === 'paused') onlineManager.setOnline(false);
        await act(async () => {
          void queryClient.invalidateQueries({ queryKey, exact: true });
        });
        await waitFor(() =>
          expect(queryClient.getQueryState(queryKey)).toMatchObject({
            fetchStatus: state === 'paused' ? 'paused' : 'fetching',
          })
        );
        await waitFor(() => {
          const currentConfirmation = screen.queryByRole('button', {
            name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
          });
          if (currentConfirmation) expect(currentConfirmation).toBeDisabled();
          else expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });
        const confirmation = screen.queryByRole('button', {
          name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
        });
        if (confirmation) {
          expect(confirmation).toBeDisabled();
          await userEvent.click(confirmation);
        }
        expect(activate).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
      } finally {
        await act(async () => {
          await queryClient.cancelQueries();
          onlineManager.setOnline(true);
        });
      }
    }
  );

  it('removes an open deletion confirmation when current administrator access is denied', async () => {
    const purge = vi.fn();
    const client = makeClient({
      'worker-environment.list': vi
        .fn()
        .mockResolvedValue({ items: [ENVIRONMENT], nextCursor: null }),
      'worker-environment.purge': purge,
    });
    const { queryClient } = renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete this Sandbox?' })).toBeInTheDocument();
    vi.mocked(client.operations['credential.list']).mockRejectedValue(
      new ApiCallError(403, 'administrator-denied')
    );
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: ['settings', 'administration', 'access'],
        exact: true,
      })
    );
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(purge).not.toHaveBeenCalled();
  });

  it('hides private candidate facts after typed denial and a later failed Items retry until success', async () => {
    const client = makeClient(
      {},
      {
        'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    renderScreen(client, queryClient);
    const queryKey = ['items', QUICK_CHAT.id, ADMIN_THREAD.id];
    try {
      await userEvent.click(await screen.findByRole('button', { name: 'Review configuration' }));
      let failRetry!: () => void;
      vi.mocked(client.operations['thread.items'])
        .mockRejectedValueOnce(new ApiCallError(403, 'private-items-denied'))
        .mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              failRetry = () => reject(new ApiCallError(500, 'private-items-unavailable'));
            })
        );
      await act(async () => {
        void queryClient.invalidateQueries({ queryKey, exact: true });
      });
      await waitFor(() => expect(failRetry).toBeDefined());
      expect(queryClient.getQueryState(queryKey)?.error).toBeNull();
      expect(queryClient.getQueryState(queryKey)?.fetchFailureReason).toMatchObject({
        status: 403,
      });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled()
      );
      expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
      expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
      await act(async () => failRetry());
      await waitFor(() =>
        expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 500 })
      );
      expect(await screen.findByText("Couldn't load this thread.")).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeDisabled();
      expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
      expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
      let restoreItems!: () => void;
      vi.mocked(client.operations['thread.items']).mockImplementation(
        () =>
          new Promise((resolve) => {
            restoreItems = () => resolve({ items: [CONFIG_ITEM], nextCursor: null });
          })
      );
      await act(async () => {
        void queryClient.refetchQueries({ queryKey, exact: true });
      });
      await waitFor(() => expect(restoreItems).toBeDefined());
      expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
      await act(async () => restoreItems());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Apply configuration' })).toBeEnabled()
      );
      expect(client.operations['administration.configuration-apply']).not.toHaveBeenCalled();
    } finally {
      await act(() => queryClient.cancelQueries({ queryKey, exact: true }));
    }
  });

  it('rechecks current administrator and exact parent authority before admitting a fresh cached candidate on remount', async () => {
    const fixture = () =>
      makeClient(
        {},
        {
          'artifact.read': vi.fn().mockResolvedValue(CONFIG_ARTIFACT),
          'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        }
      );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const first = renderScreen(fixture(), queryClient);
    expect(await screen.findByRole('button', { name: 'Review configuration' })).toBeEnabled();
    first.unmount();
    const client = fixture();
    let allowAccess!: () => void;
    let allowParent!: () => void;
    vi.mocked(client.operations['credential.list']).mockImplementation(
      () =>
        new Promise((resolve) => {
          allowAccess = () => resolve({ items: [], canManageServerCredentials: true });
        })
    );
    const readParent = vi.mocked(client.operations['thread.read']).getMockImplementation()!;
    vi.mocked(client.operations['thread.read']).mockImplementation(
      (input) =>
        new Promise((resolve) => {
          allowParent = () => {
            void Promise.resolve(readParent(input)).then(resolve);
          };
        })
    );
    renderScreen(client, queryClient);
    await waitFor(() => expect(client.operations['credential.list']).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
    expect(client.operations['thread.read']).not.toHaveBeenCalled();
    await act(async () => allowAccess());
    await waitFor(() => expect(client.operations['thread.read']).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
    expect(client.operations['administration.configuration-apply']).not.toHaveBeenCalled();
    await act(async () => allowParent());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Review configuration' })).toBeEnabled()
    );
    expect(client.operations['thread.read']).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      threadId: ADMIN_THREAD.id,
    });
    expect(client.operations['artifact.read']).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'environment', authority: 'parent' },
    { kind: 'configuration', authority: 'access' },
  ] as const)(
    'keeps the dispatched $kind outcome through $authority denial and read recovery',
    async ({ kind, authority }) => {
      let finish!: () => void;
      const activate = vi.fn().mockImplementation(
        (input: { requestId: string }) =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                affected: [{ ...CANDIDATE_PAYLOAD.affectedStorage[0], disposition: 'unknown' }],
                configuration: null,
                replaceNow: CANDIDATE_PAYLOAD.replaceNow,
                requestId: input.requestId,
                resolvedCandidate: RESOLVED_CANDIDATE,
                target: CANDIDATE_PAYLOAD.target,
              });
          })
      );
      const apply = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(CONFIG_OUTCOME);
          })
      );
      const client = makeClient(
        { 'worker-environment.activate': activate, 'administration.configuration-apply': apply },
        {
          'artifact.read': vi
            .fn()
            .mockResolvedValue(kind === 'environment' ? CANDIDATE_ARTIFACT : CONFIG_ARTIFACT),
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [kind === 'environment' ? CANDIDATE_ITEM : CONFIG_ITEM] }),
          'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
        }
      );
      const readAccess = vi.mocked(client.operations['credential.list']).getMockImplementation()!;
      const readParent = vi.mocked(client.operations['thread.read']).getMockImplementation()!;
      const { queryClient } = renderScreen(client);
      await userEvent.click(
        await screen.findByRole('button', {
          name: kind === 'environment' ? 'Review activation' : 'Review configuration',
        })
      );
      await userEvent.click(
        screen.getByRole('button', {
          name: kind === 'environment' ? 'Activate candidate' : 'Apply configuration',
        })
      );
      const effect = kind === 'environment' ? activate : apply;
      await waitFor(() => expect(effect).toHaveBeenCalledTimes(1));
      const command = queryClient
        .getMutationCache()
        .getAll()
        .find((mutation) => mutation.state.status === 'pending');
      expect(command).toBeDefined();
      const queryKey =
        authority === 'access'
          ? ['settings', 'administration', 'access']
          : ['settings', 'administration', 'thread', QUICK_CHAT.id, ADMIN_THREAD.id];
      if (authority === 'access')
        vi.mocked(client.operations['credential.list']).mockRejectedValue(
          new ApiCallError(403, 'administrator-denied')
        );
      else
        vi.mocked(client.operations['thread.read']).mockRejectedValue(
          new ApiCallError(403, 'private-parent-denied')
        );
      await act(() => queryClient.invalidateQueries({ queryKey, exact: true }));
      if (authority === 'access')
        expect(await screen.findByText('Access denied')).toBeInTheDocument();
      else
        expect(
          await screen.findByText('This private administration Thread is unavailable.')
        ).toBeInTheDocument();
      await act(async () => finish());
      await waitFor(() => expect(command?.state.status).toBe('success'));
      expect(
        screen.queryByText(
          kind === 'environment' ? 'Activation command result' : 'Configuration command result'
        )
      ).not.toBeInTheDocument();
      if (authority === 'access')
        vi.mocked(client.operations['credential.list']).mockImplementation(readAccess);
      else vi.mocked(client.operations['thread.read']).mockImplementation(readParent);
      await userEvent.click(
        screen.getByRole('button', { name: authority === 'access' ? 'Retry' : 'Try again' })
      );
      expect(
        await screen.findByText(
          kind === 'environment' ? 'Activation command result' : 'Configuration command result'
        )
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: kind === 'environment' ? 'Review activation' : 'Review configuration',
        })
      ).toBeDisabled();
      expect(queryClient.getMutationCache().getAll()).toContain(command);
      expect(effect).toHaveBeenCalledTimes(1);
    }
  );

  it('unmounts an open confirmation when the discovered candidate identity changes', async () => {
    const user = userEvent.setup();
    const applyAdministrationConfiguration = vi.fn();
    let items: Array<typeof CONFIG_ITEM | typeof CONFIG_ITEM_B> = [CONFIG_ITEM];
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': vi
          .fn()
          .mockImplementation(
            ({
              workspaceId: _workspaceId,
              artifactId,
            }: Parameters<CoreClient['operations']['artifact.read']>[0]) =>
              Promise.resolve(
                artifactId === CONFIG_CANDIDATE_B.artifactId ? CONFIG_ARTIFACT_B : CONFIG_ARTIFACT
              )
          ),
        'thread.items': vi.fn().mockImplementation(() => Promise.resolve({ items })),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    const { queryClient } = renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Review configuration' }));
    expect(screen.getByRole('dialog', { name: 'Apply configuration?' })).toBeInTheDocument();
    expect(
      screen.getAllByText(
        `Configuration Artifact ${CONFIG_CANDIDATE.artifactId} v1 · ${CONFIG_CANDIDATE.contentDigest}`
      )
    ).not.toHaveLength(0);

    items = [CONFIG_ITEM_B];
    await act(async () => {
      await queryClient.invalidateQueries();
    });

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Apply configuration?' })).not.toBeInTheDocument()
    );
    expect(await screen.findByText(/"displayName": "OpenAI staging"/)).toBeInTheDocument();
    expect(
      screen.queryByText(
        `Configuration Artifact ${CONFIG_CANDIDATE.artifactId} v1 · ${CONFIG_CANDIDATE.contentDigest}`
      )
    ).not.toBeInTheDocument();
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  it('shows a recorded apply outcome for the exact candidate on a fresh render', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const getArtifact = vi
      .fn()
      .mockImplementation(
        ({
          workspaceId: _workspaceId,
          artifactId,
        }: Parameters<CoreClient['operations']['artifact.read']>[0]) =>
          Promise.resolve(
            artifactId === CONFIG_OUTCOME_ITEM.artifactId
              ? CONFIG_OUTCOME_ARTIFACT
              : CONFIG_ARTIFACT
          )
      );
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': getArtifact,
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM, CONFIG_OUTCOME_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    expect(await screen.findByText('Configuration write persisted')).toBeInTheDocument();
    expect(screen.getByText('Reload failed')).toBeInTheDocument();
    expect(screen.getByText('Persisted')).toBeInTheDocument();
    expect(screen.queryByText('Ready for review')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review configuration' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Apply configuration' })).not.toBeInTheDocument();
    expect(getArtifact).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      artifactId: CONFIG_CANDIDATE.artifactId,
    });
    expect(getArtifact).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      artifactId: CONFIG_OUTCOME_ITEM.artifactId,
    });
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  it('ignores a catalog Artifact that is not the authorized private Thread identity', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const getArtifact = vi.fn().mockResolvedValue({
      ...CONFIG_ARTIFACT,
      threadId: 'th_00000000-0000-7429-b248-27885d480335',
      origin: { ...CONFIG_ARTIFACT.origin, threadId: 'th_00000000-0000-7429-b248-27885d480335' },
    });
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': getArtifact,
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await waitFor(() => expect(getArtifact).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('No environment candidate')).toBeInTheDocument();
    expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument();
    expect(getArtifact).toHaveBeenCalledWith({
      workspaceId: QUICK_CHAT.id,
      artifactId: CONFIG_CANDIDATE.artifactId,
    });
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  it('rejects a catalog candidate whose Artifact version differs from its reference Item', async () => {
    const applyAdministrationConfiguration = vi.fn();
    const getArtifact = vi.fn().mockResolvedValue({ ...CONFIG_ARTIFACT, version: 2 });
    const client = makeClient(
      { 'administration.configuration-apply': applyAdministrationConfiguration },
      {
        'artifact.read': getArtifact,
        'thread.items': vi.fn().mockResolvedValue({ items: [CONFIG_ITEM] }),
        'thread.list': vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
      }
    );
    renderScreen(client);

    await waitFor(() => expect(getArtifact).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Prepared configuration change')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review configuration' })).not.toBeInTheDocument();
    expect(applyAdministrationConfiguration).not.toHaveBeenCalled();
  });

  describe('a request that Core still works on after it accepted it', () => {
    const RUNNING =
      'A request is running in this conversation. Wait for it to finish before sending another.';
    const TURN = CANDIDATE_ITEM.turnId;
    const MESSAGE_ITEM = {
      id: 'it_00000000-0000-7000-8000-000000000099',
      owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
      threadId: ADMIN_THREAD.id,
      turnId: TURN,
      status: 'completed',
      type: 'user-message',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      text: 'Prepare the environment.',
      createdAt: TIMESTAMP,
      completedAt: TIMESTAMP,
    } as const;
    const PREPARED = [MESSAGE_ITEM, AUTHORED_ITEM, CANDIDATE_ITEM];

    /** A Core with one conversation, whose newest Turn and Items the case sets. */
    function workingCore() {
      const state: { turn?: object; items: readonly object[] } = { items: [] };
      const readItems = vi.fn(async (): Promise<object> => ({ ...state, nextCursor: null }));
      const submit = vi.fn(async () => {
        const turn = { id: TURN, status: 'running', items: [] };
        Object.assign(state, { turn, items: [MESSAGE_ITEM] });
        return {
          outcome: 'accepted',
          turn,
          item: MESSAGE_ITEM,
          receivingWorkspaceId: QUICK_CHAT.id,
          receivingThreadId: ADMIN_THREAD.id,
        };
      });
      const client = makeClient(
        {
          'administration.conversation-submit': submit,
          'thread.dashboard': vi.fn(async () => ({
            serverTime: TIMESTAMP,
            turns: state.turn ? [state.turn] : [],
          })),
          'worker-environment.list': vi.fn(async () => ({
            items: [ENVIRONMENT],
            nextCursor: null,
          })),
        } as never,
        {
          // The stream stays open and says nothing. A lost stream makes the page read the Items again.
          subscribeTurnEvents: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
          }),
          'thread.items': readItems,
          'artifact.read': vi.fn(async ({ artifactId }: { artifactId: string }) =>
            artifactId === AUTHORED_CANDIDATE.artifactId ? AUTHORED_ARTIFACT : CANDIDATE_ARTIFACT
          ),
        } as never
      );
      return { client, state, readItems };
    }
    const ended = { id: TURN, status: 'completed', items: [] };
    const sendButton = () => screen.getByRole('button', { name: 'Send to administration' });
    async function send(text: string) {
      await screen.findByText('Target Workspace: Project Atlas');
      await userEvent.type(screen.getByLabelText('Administration message'), text);
      await userEvent.click(sendButton());
      expect(await screen.findByText(RUNNING)).toBeInTheDocument();
    }
    const pass = (milliseconds: number) =>
      act(async () => void (await vi.advanceTimersByTimeAsync(milliseconds)));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      return () => vi.useRealTimers();
    });

    it('shows what the request prepared when its Turn ends, after one more read of the Items', async () => {
      const { client, state, readItems } = workingCore();
      renderScreen(client);
      await send('Prepare the environment.');
      // The next request can be written, and waits until this one is done.
      const box = screen.getByLabelText('Administration message');
      await userEvent.type(box, 'And then the next one.');
      expect(sendButton()).toBeDisabled();
      const whileRunning = readItems.mock.calls.length;
      await pass(5_000);
      expect(readItems).toHaveBeenCalledTimes(whileRunning);

      Object.assign(state, { turn: ended, items: PREPARED });
      await pass(5_000);
      expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
      expect(box).toHaveValue('And then the next one.');
      expect(sendButton()).toBeEnabled();
      await pass(30_000);
      expect(readItems).toHaveBeenCalledTimes(whileRunning + 1);

      // The end of the next Turn is a new end.
      const next = 'tu_00000000-0000-72c5-a55e-00fc996645c9';
      state.turn = { ...ended, id: next, status: 'running' };
      await pass(15_000);
      // The page reads more often while a Turn runs, so it must know of the Turn before the clock goes on.
      expect(await screen.findByText(RUNNING)).toBeInTheDocument();
      state.turn = { ...ended, id: next };
      await pass(5_000);
      await waitFor(() => expect(readItems).toHaveBeenCalledTimes(whileRunning + 2));
    });

    it('says why there is no answer when its Turn fails', async () => {
      const { client, state } = workingCore();
      renderScreen(client);
      await send('Prepare the environment.');
      const error = { code: 'provider_unavailable', message: 'The model did not answer in time.' };
      state.turn = { ...ended, status: 'failed', error };
      await pass(5_000);
      expect(await screen.findByText(error.message)).toBeInTheDocument();
      expect(screen.queryByText(RUNNING)).not.toBeInTheDocument();
    });

    it('does not keep Items that were asked for before the page knew that the Turn had ended', async () => {
      const { client, state, readItems } = workingCore();
      Object.assign(state, { turn: ended, items: PREPARED });
      let answerEarlyRead!: (page: object) => void;
      readItems.mockReturnValueOnce(new Promise((resolve) => (answerEarlyRead = resolve)));
      renderScreen(client, undefined, `/?threadId=${ADMIN_THREAD.id}`);
      expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
      await act(async () => answerEarlyRead({ items: [MESSAGE_ITEM], nextCursor: null }));
      expect(screen.getByText('Prepared environment change')).toBeInTheDocument();
      expect(readItems).toHaveBeenCalledTimes(2);
    });

    it('offers to read the Items again when the read after the end of the Turn failed', async () => {
      const { client, state, readItems } = workingCore();
      renderScreen(client);
      await send('Prepare the environment.');
      Object.assign(state, { turn: ended, items: PREPARED });
      readItems.mockRejectedValueOnce(new ApiCallError(500, 'items-unavailable'));
      await pass(5_000);
      const problem = (
        await screen.findByText("Couldn't check whether this conversation prepared a change.")
      ).closest('[role="alert"]');
      expect(screen.queryByText('Prepared environment change')).not.toBeInTheDocument();
      await userEvent.click(
        within(problem as HTMLElement).getByRole('button', { name: 'Try again' })
      );
      expect(await screen.findByText('Prepared environment change')).toBeInTheDocument();
    });
  });
});
