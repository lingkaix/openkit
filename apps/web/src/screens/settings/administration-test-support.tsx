import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { useComposerWorkerEnvironments } from '../chat/data';
import { AdministrationScreen } from './AdministrationScreen';

export const TIMESTAMP = '2026-09-10T00:00:00.000Z';
export const PROJECT = {
  id: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
  name: 'Project Atlas',
  kind: 'general',
  status: 'active',
  counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
export const QUICK_CHAT = {
  ...PROJECT,
  id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
  name: 'Quick Chat',
  kind: 'personal',
};
export const SECOND_PROJECT = {
  ...PROJECT,
  id: 'ws_00000000-0000-768f-80f6-8bbf108cc9a9',
  name: 'Project Borealis',
};
export const STORAGE_REF = 'wst_00000000-0000-7000-8000-000000000001';
export const CONFIG_REVISION = `sha256:${'c'.repeat(64)}`;
export const TARGET_GENERATION = `sha256:${'a'.repeat(64)}`;
export const OTHER_TARGET_GENERATION = `sha256:${'1'.repeat(64)}`;
export const ENVIRONMENT = {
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
export const ADMIN_THREAD = {
  id: 'th_00000000-0000-79b7-9009-e76cfeceddee',
  owner: { kind: 'workspace', workspaceId: QUICK_CHAT.id },
  name: 'Administration',
  preview: 'Administration',
  status: 'active',
  entryPath: 'administration',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
export const RESOLVED_CANDIDATE = {
  artifactId: 'ar_00000000-0000-7fd1-9bc1-cf5509dbe80c',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'d'.repeat(64)}`,
};
export const AUTHORED_CANDIDATE = {
  artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'e'.repeat(64)}`,
};
export const configurationReview = {
  expectedRevision: CONFIG_REVISION,
  targetGeneration: TARGET_GENERATION,
  dependencies: [],
};
export const CANDIDATE_PAYLOAD = {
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
export const CANDIDATE_ITEM = {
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
export const CANDIDATE_ARTIFACT = {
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
export const AUTHORED_PAYLOAD = {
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
export const AUTHORED_ITEM = {
  ...CANDIDATE_ITEM,
  id: 'it_00000000-0000-78aa-951f-75d06afdf490',
  artifactId: AUTHORED_CANDIDATE.artifactId,
  artifactVersion: AUTHORED_CANDIDATE.artifactVersion,
  title: 'Authored Worker environment candidate',
} as const;
export const AUTHORED_ARTIFACT = {
  ...CANDIDATE_ARTIFACT,
  id: AUTHORED_CANDIDATE.artifactId,
  title: AUTHORED_ITEM.title,
  version: AUTHORED_CANDIDATE.artifactVersion,
  content: { format: 'json', body: JSON.stringify(AUTHORED_PAYLOAD) },
  contentDigest: AUTHORED_CANDIDATE.contentDigest,
} as const;
export const CONFIG_CANDIDATE = {
  artifactId: 'ar_00000000-0000-7d2f-9722-dc8c6c8b7d8d',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'9'.repeat(64)}`,
};
export const CONFIG_PAYLOAD = {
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
export const CONFIG_ITEM = {
  ...CANDIDATE_ITEM,
  id: 'it_00000000-0000-7307-b89c-75e106cc2198',
  artifactId: CONFIG_CANDIDATE.artifactId,
  artifactVersion: CONFIG_CANDIDATE.artifactVersion,
  title: 'Administration configuration candidate',
} as const;
export const CONFIG_ARTIFACT = {
  ...CANDIDATE_ARTIFACT,
  id: CONFIG_CANDIDATE.artifactId,
  title: CONFIG_ITEM.title,
  version: CONFIG_CANDIDATE.artifactVersion,
  content: { format: 'json', body: JSON.stringify(CONFIG_PAYLOAD) },
  contentDigest: CONFIG_CANDIDATE.contentDigest,
} as const;
export const CONFIG_CANDIDATE_B = {
  artifactId: 'ar_00000000-0000-7a84-81f2-ce90862c4c99',
  artifactVersion: 1 as const,
  contentDigest: `sha256:${'6'.repeat(64)}`,
};
export const CONFIG_ITEM_B = {
  ...CONFIG_ITEM,
  id: 'it_00000000-0000-77d6-9a59-1bea0423d91c',
  artifactId: CONFIG_CANDIDATE_B.artifactId,
  artifactVersion: CONFIG_CANDIDATE_B.artifactVersion,
} as const;
export const CONFIG_ARTIFACT_B = {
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
export const CONFIG_OUTCOME = {
  candidate: CONFIG_CANDIDATE,
  persisted: true,
  reload: 'failed' as const,
  restartRequired: true,
  revision: `sha256:${'8'.repeat(64)}`,
};
export const CONFIG_OUTCOME_ITEM = {
  ...CONFIG_ITEM,
  id: 'it_00000000-0000-7d8d-a2f5-aebe8ce41dea',
  artifactId: 'ar_00000000-0000-7ccf-84a5-55f6c4fa16ff',
  title: 'Administration configuration result',
} as const;
export const CONFIG_OUTCOME_ARTIFACT = {
  ...CONFIG_ARTIFACT,
  id: CONFIG_OUTCOME_ITEM.artifactId,
  title: CONFIG_OUTCOME_ITEM.title,
  content: { format: 'json', body: JSON.stringify(CONFIG_OUTCOME) },
  contentDigest: `sha256:${'7'.repeat(64)}`,
} as const;

export function makeClient(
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
export function LocationProbe() {
  return <output aria-label="Current path">{useLocation().pathname}</output>;
}

/** What the composer of a conversation offers under Sandbox. */
export function SandboxesOfTheComposer() {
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

export function renderScreen(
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

export const secondTurnId = 'tu_00000000-0000-71df-9e29-90f5b5578e47';
const agentRevision = {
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
export const firstTurn = {
  id: AUTHORED_ITEM.turnId,
  owner: AUTHORED_ITEM.owner,
  threadId: ADMIN_THREAD.id,
};

export async function mount(
  readTurn: CoreClient['operations']['turn.read'],
  afterReload: boolean,
  dashboard?: CoreClient['operations']['thread.dashboard'],
  submit?: CoreClient['operations']['administration.conversation-submit'],
  threadList?: ReturnType<typeof projectThreads>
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
    'thread.list': threadList ?? vi.fn().mockResolvedValue({ items: [ADMIN_THREAD] }),
    'thread.items': vi.fn().mockImplementation(async () => ({
      items: afterReload || (!threadList && prepare.mock.calls.length) ? [AUTHORED_ITEM] : [],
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
      items: [agentRevision],
    }),
    'config.read': vi.fn().mockResolvedValue({
      key: agentRevision.key,
      targetGeneration: TARGET_GENERATION,
      currentRevisionId: CONFIG_REVISION,
      readSet: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
        dependencies: [],
      },
      selectedRevision: agentRevision,
      document: {
        schemaVersion: 2,
        id: 'codex',
        runtime: { image: AUTHORED_PAYLOAD.declaration },
      },
    }),
  });
  const { queryClient, remountInSameSession } = renderScreen(client);
  await screen.findByText('Agent codex');
  return { user, prepare, recover, queryClient, remountInSameSession };
}

export const projectThreads = () =>
  vi.fn().mockImplementation(({ workspaceId }) =>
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
  );
