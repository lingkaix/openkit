import {
  AppSearchResponseSchema,
  CancelSchedulerAdmissionResponseSchema,
  ConversationNavigationResponseSchema,
  InterruptedWorkerStateSchema,
  RetrySchedulerAdmissionResponseSchema,
  SchedulerAdmissionReadModelSchema,
  ThreadDashboardResponseSchema,
  ThreadTimelineResponseSchema,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient, createCoreClient } from '@openkit/core-client';
import {
  ArtifactSchema,
  ArtifactVersionSchema,
  ProductTurnSchema,
  ThreadSchema,
} from '@openkit/protocol';
import { RetryInterruptedWorkerCheckpointResponseSchema } from '@openkit/protocol/retained';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useEffect } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { isSurfaceLive } from '../../app/flags';
import { AppRoutes } from '../../app/routes';
import { surfaceById } from '../../app/surfaces';
import { useWorkspaceStore } from '../workspace-store';
import { operationsKeys, pathForSearchHit } from './data';

const TIMESTAMP = '2026-07-21T12:00:00.000Z';
const HOST_PATH = '/Users/secret/openkit-runtime';
const RAW_HANDLE = 'sandbox-pid-7777-gateway-xyz';
const POISON_SECRET = 'sk-FAKE_f236';
const SEARCH_QUERY = 'pricing';
const WORKSPACE = {
  id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  name: 'Market research',
} as const;
const WORKSPACE_B = {
  id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
  name: 'Second workspace',
} as const;

const WORKER_BASE = {
  kind: 'interrupted_worker_state' as const,
  goalId: null,
  taskId: null,
  iteration: 1,
  workerSessionId: RAW_HANDLE,
  contextDigest: 'sha256:private-context-digest',
  contextAssembly: null,
  stopReason: null,
  replayInstruction: false as const,
  materializedAt: TIMESTAMP,
  sourceUpdatedAt: TIMESTAMP,
};

/** Parses one interrupted-worker fixture, including schema-true null diagnostics. */
function interruptedWorkerState(input: unknown) {
  const parsed = InterruptedWorkerStateSchema.parse(input);
  return {
    ...parsed,
    workspaceCwd: HOST_PATH,
    secret: POISON_SECRET,
  };
}

/** Parses one interrupted-worker fixture and keeps diagnosticsSummary schema-true and non-null. */
function interruptedWorker(input: unknown) {
  const parsed = interruptedWorkerState(input);
  if (parsed.diagnosticsSummary === null) {
    throw new Error(`${parsed.checkpointId} requires a non-null diagnosticsSummary`);
  }
  return {
    ...parsed,
    diagnosticsSummary: parsed.diagnosticsSummary,
  };
}

const INTERRUPTED_WORKER = interruptedWorker({
  ...WORKER_BASE,
  checkpointId: 'ckpt_1',
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-7511-9db5-ba3f596149a8',
  turnId: 'tu_00000000-0000-794c-807d-1f5ab971587b',
  stage: 'running_worker',
  diagnosticsSummary: 'Interrupted during running_worker.',
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'retry', label: 'Retry interrupted worker turn' },
  ],
});

const INSPECT_WORKER = interruptedWorker({
  ...WORKER_BASE,
  checkpointId: 'ckpt_inspect',
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-7981-8f46-bdf4a09392f0',
  turnId: 'tu_00000000-0000-7db5-a7e5-822779119567',
  stage: 'failed',
  diagnosticsSummary: 'Interrupted after a worker failure.',
  contextDigest: 'sha256:inspect-context-digest',
  stopReason: 'error',
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'request_human', label: 'Ask the user how to recover this worker turn' },
  ],
});

const NULL_DIAGNOSTICS_WORKER = interruptedWorkerState({
  ...WORKER_BASE,
  checkpointId: 'ckpt_null_diag',
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-7623-a253-35c4435fd52e',
  turnId: 'tu_00000000-0000-7ddb-a634-435178284312',
  stage: 'failed',
  diagnosticsSummary: null,
  contextDigest: 'sha256:null-diag-context-digest',
  stopReason: 'error',
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'request_human', label: 'Ask the user how to recover this worker turn' },
  ],
});

const INELIGIBLE_AFTER_RECOVERY = interruptedWorker({
  ...INTERRUPTED_WORKER,
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'request_human', label: 'Ask the user how to recover this worker turn' },
  ],
});
const INELIGIBLE_AFTER_STALE_READ = interruptedWorker({
  ...INELIGIBLE_AFTER_RECOVERY,
  diagnosticsSummary: 'Interrupted worker now needs a human decision.',
});

const WORKSPACE_B_WORKER = interruptedWorker({
  ...WORKER_BASE,
  checkpointId: 'ckpt_ws2',
  workspaceId: WORKSPACE_B.id,
  threadId: 'th_00000000-0000-794d-8de9-6f5863469b81',
  turnId: 'tu_00000000-0000-7b7e-bd25-7a4725d64d34',
  stage: 'running_worker',
  diagnosticsSummary: 'Interrupted in the second workspace.',
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'retry', label: 'Retry interrupted worker turn' },
  ],
});

const ELIGIBLE_PEER_WORKER = interruptedWorker({
  ...WORKER_BASE,
  checkpointId: 'ckpt_peer',
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-76cb-af10-ab72c4db5175',
  turnId: 'tu_00000000-0000-738a-bfcf-bba98866d7ac',
  stage: 'running_worker',
  diagnosticsSummary: 'Unrelated interrupted worker remains eligible.',
  choices: [
    { kind: 'inspect', label: 'Inspect interrupted worker evidence', recommended: true },
    { kind: 'retry', label: 'Retry interrupted worker turn' },
  ],
});
const SAME_WORKSPACE_RETRYABLE_WORKERS = [
  INTERRUPTED_WORKER,
  ELIGIBLE_PEER_WORKER,
  INSPECT_WORKER,
  WORKSPACE_B_WORKER,
];

const DENIED_ADMISSION = {
  ...SchedulerAdmissionReadModelSchema.parse({
    queueEntryId: 'q_denied',
    requestId: 'req_denied',
    workspaceId: WORKSPACE.id,
    threadId: 'th_00000000-0000-7458-95e5-2b42a969e50c',
    turnId: 'tu_00000000-0000-76d9-9237-f1d899d89394',
    requestedAgentId: 'agent_scout',
    profileRef: 'scout/default',
    modelId: null,
    enqueuedAt: TIMESTAMP,
    status: 'denied',
    denialReason: 'authority-denied',
    queuePosition: null,
  }),
  workspaceCwd: HOST_PATH,
  runtimeHandle: RAW_HANDLE,
  secret: POISON_SECRET,
};

const QUEUED_ADMISSION = SchedulerAdmissionReadModelSchema.parse({
  ...DENIED_ADMISSION,
  queueEntryId: 'q_queued',
  requestId: 'req_queued',
  threadId: 'th_00000000-0000-79eb-b845-a67f9d51e034',
  turnId: 'tu_00000000-0000-7c31-a34f-28e860259d61',
  status: 'queued',
  denialReason: null,
  queuePosition: 1,
});

const RETRIED_ADMISSION = SchedulerAdmissionReadModelSchema.parse({
  ...DENIED_ADMISSION,
  status: 'queued',
  denialReason: null,
  queuePosition: 2,
});

const WORKSPACE_B_QUEUED = SchedulerAdmissionReadModelSchema.parse({
  ...QUEUED_ADMISSION,
  queueEntryId: 'q_ws2',
  requestId: 'req_ws2',
  workspaceId: WORKSPACE_B.id,
  threadId: 'th_00000000-0000-7a28-ab4c-a5ce1abd0af3',
  turnId: 'tu_00000000-0000-7e28-8009-d6004f3149ce',
  requestedAgentId: 'agent_ops',
  queuePosition: 3,
});

const WORKSPACE_B_DENIED = SchedulerAdmissionReadModelSchema.parse({
  ...DENIED_ADMISSION,
  queueEntryId: 'q_ws2_denied',
  requestId: 'req_ws2_denied',
  workspaceId: WORKSPACE_B.id,
  threadId: 'th_00000000-0000-778d-ac17-29db6cffa106',
  turnId: 'tu_00000000-0000-7941-8880-3fb2155f3604',
  requestedAgentId: 'agent_ops',
});

const WORKSPACE_B_DENIED_RETRIED = SchedulerAdmissionReadModelSchema.parse({
  ...WORKSPACE_B_DENIED,
  status: 'queued',
  denialReason: null,
  queuePosition: 4,
});

const SEARCH_THREAD = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'thread',
        id: 'th_00000000-0000-73b4-b684-236897cca406',
        title: 'Competitive pricing report',
        workspaceId: WORKSPACE.id,
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};

const SEARCH_ITEM = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'item',
        id: 'it_00000000-0000-7d3e-8e2a-8c9311ebf401',
        title: 'The pricing decision is in the exact message.',
        workspaceId: WORKSPACE.id,
        threadId: 'th_00000000-0000-7a11-8f8d-f62c3c768201',
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};
const SEARCH_LONG_TEXT =
  `The pricing decision is in the exact message. ${'Evidence and caveats fill the long answer. '.repeat(40)}`.trimEnd();
const SEARCH_LONG_ITEM = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'item',
        id: 'it_00000000-0000-7d3e-8e2a-8c9311ebf402',
        title: SEARCH_LONG_TEXT,
        workspaceId: WORKSPACE.id,
        threadId: SEARCH_ITEM.threadId,
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};
const SEARCH_ITEM_TURN_ID = 'tu_00000000-0000-7d42-8ac9-cbb17582f301';
const SEARCH_VIEWER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const SEARCH_THREAD_RECORD = ThreadSchema.parse({
  id: SEARCH_ITEM.threadId,
  owner: { kind: 'workspace', workspaceId: WORKSPACE.id },
  name: 'Pricing research thread',
  preview: 'Pricing research thread',
  status: 'active',
  entryPath: 'conversation',
  visibility: 'workspace',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

function searchNavigation() {
  return ConversationNavigationResponseSchema.parse({
    items: [
      {
        thread: SEARCH_THREAD_RECORD,
        activity: 'chat',
        state: 'idle',
        lastActivityAt: TIMESTAMP,
        unreadCount: 0,
      },
    ],
    nextCursor: null,
  });
}

const EMPTY_SEARCH = AppSearchResponseSchema.parse({ items: [] });
const SEARCH_CROSS_WORKSPACE = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'thread',
        id: 'th_00000000-0000-7fe0-b2ef-80794233eb26',
        title: 'Second-workspace pricing thread',
        workspaceId: WORKSPACE_B.id,
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};
const SEARCH_WORKSPACE = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'workspace',
        id: WORKSPACE_B.id,
        title: WORKSPACE_B.name,
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};
const SEARCH_ARTIFACT_BODY = 'Exact artifact-search preview body';
const SEARCH_ARTIFACT_DISTRACTOR_BODY = 'Unrelated artifact must stay closed';
const SEARCH_ARTIFACT = {
  ...AppSearchResponseSchema.parse({
    items: [
      {
        kind: 'artifact',
        id: 'ar_00000000-0000-7976-a2fa-e121e50a2a48',
        title: 'Weekly competitor summary',
        workspaceId: WORKSPACE_B.id,
      },
    ],
  }).items[0]!,
  secret: POISON_SECRET,
  localPath: HOST_PATH,
};
const SEARCH_ARTIFACT_DISTRACTOR = {
  id: 'ar_00000000-0000-7c37-9e11-9896c3b89449',
  kind: 'file' as const,
  status: 'ready' as const,
  title: 'Ops distractor file',
  summary: 'Distractor summary',
  version: 1,
};
const SEARCH_ARTIFACT_RECORD = ArtifactSchema.parse({
  id: SEARCH_ARTIFACT.id,
  workspaceId: WORKSPACE_B.id,
  threadId: 'th_00000000-0000-7fe0-b2ef-80794233eb26',
  turnId: 'tu_00000000-0000-7000-8000-000000000002',
  kind: 'report' as const,
  status: 'ready' as const,
  title: SEARCH_ARTIFACT.title,
  summary: 'One-page research summary.',
  version: 1,
  content: { format: 'markdown' as const, body: SEARCH_ARTIFACT_BODY },
  contentDigest: 'sha256:52286f2e0bdbacafd902f852cd871cd72fff890de36045da99bc90e55038e11e',
  lastMutationRequestId: 'artifact-search-preview',
  origin: {
    kind: 'turn-output',
    threadId: 'th_00000000-0000-7fe0-b2ef-80794233eb26',
    turnId: 'tu_00000000-0000-7000-8000-000000000002',
    requestId: 'artifact-search-preview',
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});
const SEARCH_ARTIFACT_VERSION = ArtifactVersionSchema.parse({
  workspaceId: SEARCH_ARTIFACT_RECORD.workspaceId,
  artifactId: SEARCH_ARTIFACT_RECORD.id,
  artifactVersion: SEARCH_ARTIFACT_RECORD.version,
  parentVersion: null,
  title: SEARCH_ARTIFACT_RECORD.title,
  summary: SEARCH_ARTIFACT_RECORD.summary,
  contentDigest: SEARCH_ARTIFACT_RECORD.contentDigest,
  actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
  threadId: SEARCH_ARTIFACT_RECORD.threadId,
  turnId: SEARCH_ARTIFACT_RECORD.turnId,
  requestId: SEARCH_ARTIFACT_RECORD.lastMutationRequestId,
  recordedAt: SEARCH_ARTIFACT_RECORD.updatedAt,
});
const SEARCH_ARTIFACT_DESTINATION = `/artifacts?workspaceId=${WORKSPACE_B.id}&artifact=${SEARCH_ARTIFACT.id}`;
const WORKER_RELEASE_ACTION = /release checkpoint|fresh attempt/i;
const WORKER_RETRY_SUCCESS = RetryInterruptedWorkerCheckpointResponseSchema.parse({
  outcome: 'released_for_retry',
  turnId: INTERRUPTED_WORKER.turnId,
});
const WORKSPACE_B_WORKER_RETRY = RetryInterruptedWorkerCheckpointResponseSchema.parse({
  outcome: 'released_for_retry',
  turnId: WORKSPACE_B_WORKER.turnId,
});
const WORKER_RETRY_MUTATION = RetryInterruptedWorkerCheckpointResponseSchema.parse({
  outcome: 'released_for_retry',
  turnId: 'tu_00000000-0000-7ed9-a8f0-4a8199ac8989',
});
const SCHEDULER_RETRY_MUTATION = RetrySchedulerAdmissionResponseSchema.parse({ retried: true });
const SCHEDULER_CANCEL_MUTATION = CancelSchedulerAdmissionResponseSchema.parse({ cancelled: true });

const ALL_WORKERS = [INTERRUPTED_WORKER, INSPECT_WORKER, WORKSPACE_B_WORKER];

type AppOverrides = Partial<CoreClient['app'] & CoreClient['operations']>;
type CoreOverrides = Partial<CoreClient['core'] & CoreClient['operations']>;
type User = ReturnType<typeof userEvent.setup>;

/** Creates a caller-controlled promise for proving pre-settlement UI state. */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

/** Returns scheduler admissions owned by one selected Workspace. */
function schedulerItemsFor(workspaceId: string) {
  return workspaceId === WORKSPACE_B.id
    ? [WORKSPACE_B_QUEUED]
    : [DENIED_ADMISSION, QUEUED_ADMISSION];
}

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(app: AppOverrides = {}, core: CoreOverrides = {}): CoreClient {
  return {
    artifactFiles: createCoreClient({ baseUrl: 'http://core.test' }).artifactFiles,
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...core,
    },
    app: { ...app },
    agents: {
      list: vi.fn().mockResolvedValue({ items: [] }),
    },

    operations: {
      'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_THREAD] }),
      'recovery.worker-list': vi.fn().mockResolvedValue({ items: ALL_WORKERS }),
      'recovery.checkpoint-retry': vi.fn().mockResolvedValue(WORKER_RETRY_SUCCESS),
      'scheduler.list': vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
          Promise.resolve({ items: schedulerItemsFor(workspaceId) })
        ),
      'scheduler.retry': vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION),
      'scheduler.cancel': vi.fn().mockResolvedValue(SCHEDULER_CANCEL_MUTATION),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.dashboard': vi.fn().mockResolvedValue({ activeWork: [] }),
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      ...core,
      ...app,
      'workspace.list':
        core['workspace.list'] ??
        app['workspace.list'] ??
        vi.fn().mockResolvedValue({
          items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
    },
  } as unknown as CoreClient;
}

/** Reports committed locations, not renders; distinct same-URL transitions still count. */
function LocationProbe({ onChange }: { onChange: (pathname: string) => void }) {
  const location = useLocation();
  useEffect(() => {
    onChange(`${location.pathname}${location.search}`);
  }, [location, onChange]);
  return null;
}

/** Renders production routes with a caller-selected query freshness policy. */
function renderApp(
  path: string,
  client: CoreClient,
  onLocation?: (pathname: string) => void,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          {onLocation ? <LocationProbe onChange={onLocation} /> : null}
          {children}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(<AppRoutes />));
  return client;
}

/** Opens the Search palette from the sidebar row and types one query; it searches as it settles. */
/** Opens a Workspace place from the current Workspace group's ⋯ menu (B2). */
async function openWorkspacePlace(user: User, name: string) {
  const [options] = await screen.findAllByRole('button', { name: / options$/ });
  await user.click(options!);
  await user.click(await screen.findByRole('menuitem', { name }));
}

async function submitSearch(user: User, query = SEARCH_QUERY) {
  const searchbox = screen.queryByRole('searchbox', { name: /search/i });
  if (!searchbox) {
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await user.type(await screen.findByRole('searchbox', { name: /search/i }), query);
  } else {
    await user.type(searchbox, query);
  }
}

/** Returns the nearest row container for one labeled recovery item. */
function rowFor(region: HTMLElement, label: string) {
  const node = within(region).getByText(label);
  const row = node.closest('li, article, [role="listitem"]') ?? node.parentElement;
  if (!(row instanceof HTMLElement)) {
    throw new Error(`missing recovery row for ${label}`);
  }
  return row;
}

/** Treats a missing control and a disabled control as equally unusable. */
function expectActionUnavailable(scope: HTMLElement, name: string | RegExp) {
  for (const button of within(scope).queryAllByRole('button', { name })) {
    expect(button).toBeDisabled();
  }
}

/** Worker mutation controls: truthful release/fresh-attempt copy, or current generic Retry. */
function workerActionButtons(scope: HTMLElement) {
  const release = within(scope).queryAllByRole('button', { name: WORKER_RELEASE_ACTION });
  return release.length > 0 ? release : within(scope).queryAllByRole('button', { name: 'Retry' });
}

/** Returns the one worker mutation control in a row or workers region. */
function workerActionButton(scope: HTMLElement) {
  const buttons = workerActionButtons(scope);
  if (buttons.length === 0) {
    throw new Error('missing worker mutation action');
  }
  return buttons[0]!;
}

/** Worker mutation is absent or disabled, including generic Retry copy. */
function expectWorkerActionUnavailable(scope: HTMLElement) {
  expectActionUnavailable(scope, WORKER_RELEASE_ACTION);
  expectActionUnavailable(scope, 'Retry');
}

/** Captures the stable request identity from one interrupted-worker retry. */
function workerRetryRequestId(retry: ReturnType<typeof vi.fn>) {
  const requestId = retry.mock.calls[0]?.[0].requestId;
  expect(requestId).toEqual(expect.any(String));
  return requestId as string;
}

/** Returns recovery.checkpoint-retry calls for one exact worker lineage. */
function workerRetryCallsFor(
  retry: ReturnType<typeof vi.fn>,
  worker: Pick<typeof INTERRUPTED_WORKER, 'workspaceId' | 'threadId' | 'turnId'>
) {
  return retry.mock.calls.filter(
    (call) =>
      call[0].workspaceId === worker.workspaceId &&
      call[0].threadId === worker.threadId &&
      call[0].turnId === worker.turnId
  );
}

/** Returns scheduler.list calls for one Workspace. */
function schedulerReadsFor(list: ReturnType<typeof vi.fn>, workspaceId: string) {
  return list.mock.calls.filter((call) => call[0].workspaceId === workspaceId);
}

const INSPECT_FIELD_LABELS = [
  ['Checkpoint ID', INSPECT_WORKER.checkpointId],
  ['Turn ID', INSPECT_WORKER.turnId],
  ['Stage', INSPECT_WORKER.stage],
  ['Context digest', INSPECT_WORKER.contextDigest as string],
  ['Stop reason', INSPECT_WORKER.stopReason as string],
] as const;

/** Returns the ARIA inspect toggle and its controlled panel for one worker row. */
function inspectDisclosure(row: HTMLElement) {
  const toggle = within(row).getByRole('button', { name: /inspect/i });
  expect(toggle).toHaveAttribute('aria-expanded');
  expect(toggle).toHaveAttribute('aria-controls');
  const panel = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
  expect(panel).toBeInstanceOf(HTMLElement);
  return { toggle, panel: panel as HTMLElement };
}

/** Asserts inspect is collapsed and every labeled diagnostic field value is absent. */
function expectInspectCollapsed(row: HTMLElement) {
  const disclosure = inspectDisclosure(row);
  expect(disclosure.toggle).toHaveAttribute('aria-expanded', 'false');
  for (const [label, value] of INSPECT_FIELD_LABELS) {
    expect(within(row).queryByText(label, { exact: true })).toBeNull();
    expect(within(row).queryByText(value, { exact: true })).toBeNull();
  }
}

/** Asserts inspect is expanded and each diagnostic field has an explicit accessible label. */
function expectInspectExpanded(row: HTMLElement) {
  const disclosure = inspectDisclosure(row);
  expect(disclosure.toggle).toHaveAttribute('aria-expanded', 'true');
  for (const [label, value] of INSPECT_FIELD_LABELS) {
    expect(within(disclosure.panel).getByText(label, { exact: true })).toBeInTheDocument();
    expect(within(disclosure.panel).getByText(value, { exact: true })).toBeInTheDocument();
  }
}

/** Clicks the inspect disclosure toggle. */
async function toggleInspect(user: User, row: HTMLElement) {
  await user.click(within(row).getByRole('button', { name: /inspect/i }));
}

function poisonDom() {
  const serialized = document.documentElement.outerHTML;
  expect(serialized).not.toContain(HOST_PATH);
  expect(serialized).not.toContain(RAW_HANDLE);
  expect(serialized).not.toContain(POISON_SECRET);
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('LocationProbe navigation observation', () => {
  it('does not count a render-only update as navigation', () => {
    const onLocation = vi.fn();
    const view = render(
      <MemoryRouter initialEntries={['/probe']}>
        <LocationProbe onChange={onLocation} />
        <p>Before</p>
      </MemoryRouter>
    );
    expect(onLocation.mock.calls).toEqual([['/probe']]);

    view.rerender(
      <MemoryRouter initialEntries={['/probe']}>
        <LocationProbe onChange={onLocation} />
        <p>After</p>
      </MemoryRouter>
    );
    expect(onLocation.mock.calls).toEqual([['/probe']]);
  });

  it('still counts separate committed navigations to the same URL', async () => {
    const user = userEvent.setup();
    const onLocation = vi.fn();
    render(
      <MemoryRouter initialEntries={['/probe']}>
        <LocationProbe onChange={onLocation} />
        <Link to="/probe">Navigate to the same URL</Link>
      </MemoryRouter>
    );
    expect(onLocation.mock.calls).toEqual([['/probe']]);

    await user.click(screen.getByRole('link', { name: 'Navigate to the same URL' }));
    await user.click(screen.getByRole('link', { name: 'Navigate to the same URL' }));
    expect(onLocation.mock.calls).toEqual([['/probe'], ['/probe'], ['/probe']]);
  });
});

describe('Recovery and search', () => {
  it.each([401, 403])(
    'hides cached private recovery rows and blocks actions after a %s current read',
    async (status) => {
      const user = userEvent.setup();
      const workersRead = vi
        .fn()
        .mockResolvedValueOnce({ items: ALL_WORKERS })
        .mockRejectedValue(
          new ApiCallError(status, 'private read denial', {
            code: 'workspace_access_denied',
            details: { secret: POISON_SECRET },
          })
        );
      const admissionsRead = vi
        .fn()
        .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
        .mockRejectedValue(
          new ApiCallError(status, 'private read denial', {
            code: 'workspace_access_denied',
            details: { secret: POISON_SECRET },
          })
        );
      const client = makeClient({
        'recovery.worker-list': workersRead,
        'scheduler.list': admissionsRead,
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
      });
      renderApp('/recovery', client, undefined, queryClient);
      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
      await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
      await toggleInspect(user, rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
      expectInspectExpanded(rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
      await act(async () => {
        await Promise.all([
          queryClient.refetchQueries({
            queryKey: operationsKeys.workers(WORKSPACE.id),
            exact: true,
          }),
          queryClient.refetchQueries({
            queryKey: operationsKeys.admissions(WORKSPACE.id),
            exact: true,
          }),
        ]);
      });
      expect(await within(workers).findByRole('alert')).toHaveTextContent(
        /couldn't load interrupted workers/i
      );
      expect(await within(scheduler).findByRole('alert')).toHaveTextContent(
        /couldn't load scheduler admissions/i
      );
      expect
        .soft(queryClient.getQueryState(operationsKeys.workers(WORKSPACE.id))?.error)
        .toMatchObject({
          status,
          code: 'workspace_access_denied',
          message: "Couldn't load interrupted workers.",
          details: undefined,
        });
      expect
        .soft(queryClient.getQueryState(operationsKeys.admissions(WORKSPACE.id))?.error)
        .toMatchObject({
          status,
          code: 'workspace_access_denied',
          message: "Couldn't load scheduler admissions.",
          details: undefined,
        });
      expect.soft(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
      expect.soft(within(workers).queryByText(INSPECT_WORKER.contextDigest as string)).toBeNull();
      expect.soft(within(scheduler).queryByText(DENIED_ADMISSION.requestedAgentId)).toBeNull();
      expectWorkerActionUnavailable(workers);
      expectActionUnavailable(scheduler, 'Retry');
      expectActionUnavailable(scheduler, 'Cancel');
      expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    }
  );

  it('keeps generic stale recovery observations inspectable while read retry blocks new effects', async () => {
    const user = userEvent.setup();
    const retryWorkers = createDeferred<{ items: unknown[] }>();
    const retryAdmissions = createDeferred<{ items: unknown[] }>();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockRejectedValueOnce(new ApiCallError(500, 'private read failure'))
      .mockReturnValue(retryWorkers.promise);
    const admissionsRead = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockRejectedValueOnce(new ApiCallError(500, 'private read failure'))
      .mockReturnValue(retryAdmissions.promise);
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'scheduler.list': admissionsRead,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    await act(async () => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: operationsKeys.workers(WORKSPACE.id), exact: true }),
        queryClient.refetchQueries({
          queryKey: operationsKeys.admissions(WORKSPACE.id),
          exact: true,
        }),
      ]);
    });
    const workerAlert = await within(workers).findByRole('alert');
    const schedulerAlert = await within(scheduler).findByRole('alert');
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(scheduler).getByText(DENIED_ADMISSION.requestedAgentId)).toBeInTheDocument();
    await toggleInspect(user, rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
    expectInspectExpanded(rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
    expectWorkerActionUnavailable(workers);
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    await user.click(within(workerAlert).getByRole('button', { name: 'Try again' }));
    await user.click(within(schedulerAlert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(workersRead).toHaveBeenCalledTimes(3);
      expect(admissionsRead).toHaveBeenCalledTimes(3);
    });
    expectWorkerActionUnavailable(workers);
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    await act(async () => {
      retryWorkers.resolve({ items: ALL_WORKERS });
      retryAdmissions.resolve({ items: [DENIED_ADMISSION] });
      await Promise.all([retryWorkers.promise, retryAdmissions.promise]);
    });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
  });

  it('preserves an unknown worker command identity through denied-read inspection and authorized retry', async () => {
    const user = userEvent.setup();
    const deniedRead = createDeferred<{ items: unknown[] }>();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValueOnce(deniedRead.promise)
      .mockResolvedValue({ items: ALL_WORKERS });
    const release = vi
      .fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockReturnValue(createDeferred<unknown>().promise);
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'recovery.checkpoint-retry': release,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    await user.click(workerActionButton(workers));
    expect(await within(workers).findByRole('alert')).toHaveTextContent(
      /couldn't release the checkpoint/i
    );
    const originalCommand = release.mock.calls[0]?.[0];
    expect(originalCommand).toEqual({
      workspaceId: WORKSPACE.id,
      threadId: INTERRUPTED_WORKER.threadId,
      turnId: INTERRUPTED_WORKER.turnId,
      requestId: expect.any(String),
    });
    let refresh!: Promise<void>;
    act(() => {
      refresh = queryClient.refetchQueries({
        queryKey: operationsKeys.workers(WORKSPACE.id),
        exact: true,
      });
    });
    await waitFor(() => expect(workersRead).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(within(workers).queryByRole('button', { name: 'Try again' })).toBeNull()
    );
    expect(release.mock.calls).toEqual([[originalCommand]]);
    await act(async () => {
      deniedRead.reject(new ApiCallError(403, 'private denied read'));
      await refresh;
    });
    const deniedAlert = await within(workers).findByRole('alert');
    expect(deniedAlert).toHaveTextContent(/couldn't load interrupted workers/i);
    await user.click(within(deniedAlert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(workersRead).toHaveBeenCalledTimes(3));
    const unknownAlert = await within(workers).findByRole('alert');
    expect(unknownAlert).toHaveTextContent(/couldn't release the checkpoint/i);
    expectWorkerActionUnavailable(workers);
    expect(release).toHaveBeenCalledTimes(1);
    await user.click(within(unknownAlert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(release.mock.calls).toEqual([[originalCommand], [originalCommand]]));
  });

  it('keeps generic stale recovery observations unavailable after denial and remount', async () => {
    const user = userEvent.setup();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockRejectedValueOnce(new ApiCallError(403, 'private denied read'))
      .mockRejectedValue(new ApiCallError(500, 'private read failure'));
    const admissionsRead = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockRejectedValueOnce(new ApiCallError(403, 'private denied read'))
      .mockRejectedValue(new ApiCallError(500, 'private read failure'));
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'scheduler.list': admissionsRead,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    await waitFor(() =>
      expect(
        workerActionButton(screen.getByRole('region', { name: 'Interrupted workers' }))
      ).toBeEnabled()
    );
    await act(async () => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: operationsKeys.workers(WORKSPACE.id), exact: true }),
        queryClient.refetchQueries({
          queryKey: operationsKeys.admissions(WORKSPACE.id),
          exact: true,
        }),
      ]);
    });
    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    await screen.findByRole('heading', { level: 1, name: 'Needs you' });
    await openWorkspacePlace(user, 'Recovery');
    await screen.findByRole('heading', { level: 1, name: 'Recovery' });
    // Refresh explicitly to isolate denial disposal from mount admission.
    await act(async () => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: operationsKeys.workers(WORKSPACE.id), exact: true }),
        queryClient.refetchQueries({
          queryKey: operationsKeys.admissions(WORKSPACE.id),
          exact: true,
        }),
      ]);
    });
    expect(workersRead.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(admissionsRead.mock.calls.length).toBeGreaterThanOrEqual(3);
    const workers = screen.getByRole('region', { name: 'Interrupted workers' });
    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    expect(await within(workers).findByRole('alert')).toHaveTextContent(
      /couldn't load interrupted workers/i
    );
    expect(await within(scheduler).findByRole('alert')).toHaveTextContent(
      /couldn't load scheduler admissions/i
    );
    expect.soft(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect.soft(within(scheduler).queryByText(DENIED_ADMISSION.requestedAgentId)).toBeNull();
    expect(within(workers).queryByText('No interrupted workers')).toBeNull();
    expect(within(scheduler).queryByText('No scheduler admissions')).toBeNull();
    expectWorkerActionUnavailable(workers);
    expectActionUnavailable(scheduler, 'Cancel');
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
  });

  it('keeps the original worker recovery lock after a canceled settlement read while another Workspace is selected', async () => {
    const user = userEvent.setup();
    const departedRead = createDeferred<{ items: unknown[] }>();
    const currentRead = createDeferred<{ items: unknown[] }>();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValueOnce(departedRead.promise)
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValue(currentRead.promise);
    const release = vi
      .fn()
      .mockRejectedValue(
        new ApiCallError(409, 'private recovery failure', { code: 'recovery_required' })
      );
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'recovery.checkpoint-retry': release,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    await user.click(workerActionButton(workers));
    await waitFor(() => expect(workersRead).toHaveBeenCalledTimes(2));
    const originalCommand = release.mock.calls[0]?.[0];
    expect(originalCommand).toEqual({
      workspaceId: WORKSPACE.id,
      threadId: INTERRUPTED_WORKER.threadId,
      turnId: INTERRUPTED_WORKER.turnId,
      requestId: expect.any(String),
    });
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await screen.findByText(WORKSPACE_B_WORKER.diagnosticsSummary);
    await act(async () => {
      await queryClient.cancelQueries({
        queryKey: operationsKeys.workers(WORKSPACE.id),
        exact: true,
      });
    });
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await screen.findByText(INTERRUPTED_WORKER.diagnosticsSummary);
    const recovery = await within(workers).findByRole('alert');
    expect(recovery).toHaveTextContent('Recovery required');
    expectWorkerActionUnavailable(workers);
    await act(async () => {
      departedRead.resolve({ items: ALL_WORKERS });
      await departedRead.promise;
    });
    expectWorkerActionUnavailable(workers);
    expect(release.mock.calls).toEqual([[originalCommand]]);
    await user.click(within(recovery).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(workersRead).toHaveBeenCalledTimes(5));
    expectWorkerActionUnavailable(workers);
    expect(release.mock.calls).toEqual([[originalCommand]]);
    await act(async () => {
      currentRead.resolve({ items: ALL_WORKERS });
      await currentRead.promise;
    });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    expect(within(workers).queryByRole('alert')).toBeNull();
    expect(release.mock.calls).toEqual([[originalCommand]]);
  });

  it('keeps recorded Recovery observations inspectable while a paused current read blocks effects until resume completes', async () => {
    const user = userEvent.setup();
    const workersReread = createDeferred<{ items: unknown[] }>();
    const admissionsReread = createDeferred<{ items: unknown[] }>();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValue(workersReread.promise);
    const admissionsRead = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockReturnValue(admissionsReread.promise);
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'scheduler.list': admissionsRead,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    onlineManager.setOnline(true);
    try {
      renderApp('/recovery', client, undefined, queryClient);
      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
      await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
      act(() => onlineManager.setOnline(false));
      await act(async () => {
        await Promise.all([
          queryClient.refetchQueries({
            queryKey: operationsKeys.workers(WORKSPACE.id),
            exact: true,
          }),
          queryClient.refetchQueries({
            queryKey: operationsKeys.admissions(WORKSPACE.id),
            exact: true,
          }),
        ]);
      });
      await waitFor(() => {
        expect(queryClient.getQueryState(operationsKeys.workers(WORKSPACE.id))?.fetchStatus).toBe(
          'paused'
        );
        expect(
          queryClient.getQueryState(operationsKeys.admissions(WORKSPACE.id))?.fetchStatus
        ).toBe('paused');
      });
      expect(workersRead).toHaveBeenCalledTimes(1);
      expect(admissionsRead).toHaveBeenCalledTimes(1);
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expect(within(scheduler).getByText(DENIED_ADMISSION.requestedAgentId)).toBeInTheDocument();
      await toggleInspect(user, rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
      expectInspectExpanded(rowFor(workers, INSPECT_WORKER.diagnosticsSummary));
      expectWorkerActionUnavailable(workers);
      expectActionUnavailable(scheduler, 'Retry');
      expectActionUnavailable(scheduler, 'Cancel');
      act(() => onlineManager.setOnline(true));
      await waitFor(() => {
        expect(workersRead).toHaveBeenCalledTimes(2);
        expect(admissionsRead).toHaveBeenCalledTimes(2);
      });
      expectWorkerActionUnavailable(workers);
      expectActionUnavailable(scheduler, 'Cancel');
      await act(async () => {
        workersReread.resolve({ items: ALL_WORKERS });
        admissionsReread.resolve({ items: [DENIED_ADMISSION] });
        await Promise.all([workersReread.promise, admissionsReread.promise]);
      });
      await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();
      expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  it.each(['worker', 'scheduler'] as const)(
    'does not settle a pending %s command from a read retry started before its result',
    async (subject) => {
      const user = userEvent.setup();
      const command = createDeferred<unknown>();
      const firstRead = createDeferred<{ items: unknown[] }>();
      const pendingRead = createDeferred<{ items: unknown[] }>();
      const postResultRead = createDeferred<{ items: unknown[] }>();
      const rows = subject === 'worker' ? ALL_WORKERS : [DENIED_ADMISSION];
      const read = vi
        .fn()
        .mockResolvedValueOnce({ items: rows })
        .mockRejectedValueOnce(new ApiCallError(403, 'private denied read'))
        .mockReturnValueOnce(firstRead.promise)
        .mockRejectedValueOnce(new ApiCallError(403, 'private denied read'))
        .mockReturnValueOnce(pendingRead.promise)
        .mockReturnValue(postResultRead.promise);
      const mutation = vi.fn().mockReturnValue(command.promise);
      const client = makeClient(
        subject === 'worker'
          ? { 'recovery.worker-list': read, 'recovery.checkpoint-retry': mutation }
          : { 'scheduler.list': read, 'scheduler.retry': mutation }
      );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
      });
      renderApp('/recovery', client, undefined, queryClient);
      const region = await screen.findByRole('region', {
        name: subject === 'worker' ? 'Interrupted workers' : 'Scheduler admissions',
      });
      const queryKey =
        subject === 'worker'
          ? operationsKeys.workers(WORKSPACE.id)
          : operationsKeys.admissions(WORKSPACE.id);
      if (subject === 'worker') {
        await waitFor(() => expect(workerActionButton(region)).toBeEnabled());
        await user.click(workerActionButton(region));
      } else {
        await user.click(within(region).getByRole('button', { name: 'Retry' }));
      }
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
      const originalCommand = mutation.mock.calls[0]?.[0];
      expect(originalCommand).toEqual(
        subject === 'worker'
          ? {
              workspaceId: WORKSPACE.id,
              threadId: INTERRUPTED_WORKER.threadId,
              turnId: INTERRUPTED_WORKER.turnId,
              requestId: expect.any(String),
            }
          : { workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }
      );
      await act(async () => {
        await queryClient.refetchQueries({ queryKey, exact: true });
      });
      const readError = await within(region).findByRole('alert');
      await user.click(within(readError).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      await act(async () => {
        firstRead.resolve({ items: rows });
        await firstRead.promise;
      });
      await within(region).findByText(
        subject === 'worker'
          ? INTERRUPTED_WORKER.diagnosticsSummary
          : DENIED_ADMISSION.requestedAgentId
      );
      if (subject === 'worker') {
        expectWorkerActionUnavailable(region);
        await user.click(workerActionButton(region));
      } else {
        expectActionUnavailable(region, 'Retry');
        expectActionUnavailable(region, 'Cancel');
        await user.click(within(region).getByRole('button', { name: 'Retry' }));
        await user.click(within(region).getByRole('button', { name: 'Cancel' }));
      }
      expect(mutation.mock.calls).toEqual([[originalCommand]]);
      expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
      await act(async () => {
        await queryClient.refetchQueries({ queryKey, exact: true });
      });
      const secondReadError = await within(region).findByRole('alert');
      await user.click(within(secondReadError).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(5));
      await act(async () => {
        command.resolve(subject === 'worker' ? WORKER_RETRY_SUCCESS : SCHEDULER_RETRY_MUTATION);
        await command.promise;
      });
      await waitFor(() => expect(read).toHaveBeenCalledTimes(6));
      await act(async () => {
        pendingRead.resolve({ items: rows });
        await pendingRead.promise;
      });
      expect(mutation.mock.calls).toEqual([[originalCommand]]);
      if (subject === 'worker') expectWorkerActionUnavailable(region);
      else {
        expectActionUnavailable(region, 'Retry');
        expectActionUnavailable(region, 'Cancel');
      }
      await act(async () => {
        postResultRead.resolve({ items: rows });
        await postResultRead.promise;
      });
      if (subject === 'worker')
        await waitFor(() => expect(workerActionButton(region)).toBeEnabled());
      else
        await waitFor(() =>
          expect(within(region).getByRole('button', { name: 'Retry' })).toBeEnabled()
        );
      expect(mutation.mock.calls).toEqual([[originalCommand]]);
    }
  );

  it('starts current recovery reads on a fresh-cache remount before enabling actions', async () => {
    const user = userEvent.setup();
    const workersRead = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValue(createDeferred<{ items: unknown[] }>().promise);
    const admissionsRead = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockReturnValue(createDeferred<{ items: unknown[] }>().promise);
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'scheduler.list': admissionsRead,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    await waitFor(() =>
      expect(
        workerActionButton(screen.getByRole('region', { name: 'Interrupted workers' }))
      ).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    await screen.findByRole('heading', { level: 1, name: 'Needs you' });
    await openWorkspacePlace(user, 'Recovery');
    await screen.findByRole('heading', { level: 1, name: 'Recovery' });
    await waitFor(() => {
      expect(workersRead).toHaveBeenCalledTimes(2);
      expect(admissionsRead).toHaveBeenCalledTimes(2);
    });
    expectWorkerActionUnavailable(screen.getByRole('region', { name: 'Interrupted workers' }));
    expectActionUnavailable(screen.getByRole('region', { name: 'Scheduler admissions' }), 'Cancel');
  });

  it('does not use departed pending recovery reads to authorize a later mount', async () => {
    const user = userEvent.setup();
    const departedWorkers = createDeferred<{ items: unknown[] }>();
    const departedAdmissions = createDeferred<{ items: unknown[] }>();
    const currentWorkers = createDeferred<{ items: unknown[] }>();
    const currentAdmissions = createDeferred<{ items: unknown[] }>();
    const workersRead = vi
      .fn()
      .mockReturnValueOnce(departedWorkers.promise)
      .mockReturnValue(currentWorkers.promise);
    const admissionsRead = vi
      .fn()
      .mockReturnValueOnce(departedAdmissions.promise)
      .mockReturnValue(currentAdmissions.promise);
    const client = makeClient({
      'recovery.worker-list': workersRead,
      'scheduler.list': admissionsRead,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    renderApp('/recovery', client, undefined, queryClient);
    await waitFor(() => expect(workersRead).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    await screen.findByRole('heading', { level: 1, name: 'Needs you' });
    await openWorkspacePlace(user, 'Recovery');
    await screen.findByRole('heading', { level: 1, name: 'Recovery' });
    await act(async () => {
      departedWorkers.resolve({ items: ALL_WORKERS });
      departedAdmissions.resolve({ items: [DENIED_ADMISSION] });
      await Promise.all([departedWorkers.promise, departedAdmissions.promise]);
    });
    await waitFor(() => {
      expect(workersRead).toHaveBeenCalledTimes(2);
      expect(admissionsRead).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(screen.queryByText(DENIED_ADMISSION.requestedAgentId)).toBeNull();
    await act(async () => {
      currentWorkers.resolve({ items: ALL_WORKERS });
      currentAdmissions.resolve({ items: [DENIED_ADMISSION] });
      await Promise.all([currentWorkers.promise, currentAdmissions.promise]);
    });
    await waitFor(() =>
      expect(
        workerActionButton(screen.getByRole('region', { name: 'Interrupted workers' }))
      ).toBeEnabled()
    );
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
  });

  it('groups interrupted-worker and scheduler recovery on a published workflow', async () => {
    const user = userEvent.setup();
    let pathname = '';
    const client = makeClient();
    renderApp('/recovery', client, (next) => {
      pathname = next;
    });

    expect(await screen.findByRole('heading', { level: 1, name: 'Recovery' })).toBeInTheDocument();
    expect(screen.queryByText(/not yet backed by the kernel/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/doesn't exist/i)).not.toBeInTheDocument();

    // B2: Recovery is a place in the Workspace group's ⋯ menu.
    const [options] = await screen.findAllByRole('button', { name: / options$/ });
    await user.click(options!);
    expect(await screen.findByRole('menuitem', { name: 'Recovery' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(workers).getByText(INSPECT_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(
      within(workers).queryByText(WORKSPACE_B_WORKER.diagnosticsSummary)
    ).not.toBeInTheDocument();
    expect(workerActionButtons(workers)).toHaveLength(1);

    const inspectRow = rowFor(workers, INSPECT_WORKER.diagnosticsSummary);
    expect(workerActionButtons(inspectRow)).toHaveLength(0);
    const inspectAffordance = within(inspectRow).queryByRole('button', { name: /inspect/i });
    if (inspectAffordance) {
      await user.click(inspectAffordance);
    }
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();

    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    expect(within(scheduler).getAllByRole('button', { name: 'Cancel' })).toHaveLength(2);
    expect(within(scheduler).queryByText('agent_ops', { exact: true })).not.toBeInTheDocument();

    expect(
      screen.queryByRole('button', {
        name: /recovery\.(worker-list|checkpoint-retry)|scheduler\.(list|retry|cancel)|searchApp/i,
      })
    ).toBeNull();
    poisonDom();

    await waitFor(() => {
      expect(vi.mocked(client.operations['recovery.worker-list']).mock.calls).toEqual([[{}]]);
      expect(vi.mocked(client.operations['scheduler.list']).mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id }],
      ]);
    });
    expect(client.operations['app.search']).not.toHaveBeenCalled();
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(pathname).toBe('/recovery');

    const surface = surfaceById('recovery');
    expect(surface).toMatchObject({
      title: 'Recovery',
      path: '/recovery',
      tier: 'A',
      nav: 'workspace-compact',
    });
    expect(isSurfaceLive(surface!)).toBe(true);
  });

  it('keeps cached recovery actions disabled across route remount until authoritative reads succeed', async () => {
    const user = userEvent.setup();
    const workerReread = createDeferred<{ items: unknown[] }>();
    const schedulerReread = createDeferred<{ items: unknown[] }>();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValueOnce(workerReread.promise);
    const listSchedulerAdmissions = vi
      .fn()
      .mockResolvedValueOnce({ items: schedulerItemsFor(WORKSPACE.id) })
      .mockReturnValueOnce(schedulerReread.promise);
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'scheduler.list': listSchedulerAdmissions,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    await waitFor(() => expect(workerActionButton(workers)).toBeEnabled());
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Needs you' })).toBeInTheDocument();
    await openWorkspacePlace(user, 'Recovery');
    expect(await screen.findByRole('heading', { level: 1, name: 'Recovery' })).toBeInTheDocument();
    await waitFor(() => {
      expect(listInterruptedWorkers).toHaveBeenCalledTimes(2);
      expect(listSchedulerAdmissions).toHaveBeenCalledTimes(2);
    });

    expectWorkerActionUnavailable(screen.getByRole('region', { name: 'Interrupted workers' }));
    expectActionUnavailable(screen.getByRole('region', { name: 'Scheduler admissions' }), 'Retry');
    expectActionUnavailable(screen.getByRole('region', { name: 'Scheduler admissions' }), 'Cancel');

    await act(async () => {
      workerReread.reject(new Error('worker reread failed'));
      schedulerReread.reject(new Error('scheduler reread failed'));
      await Promise.allSettled([workerReread.promise, schedulerReread.promise]);
    });

    const remountedWorkers = screen.getByRole('region', { name: 'Interrupted workers' });
    const remountedScheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    expect(await within(remountedWorkers).findByRole('alert')).toHaveTextContent(
      /couldn't load interrupted workers/i
    );
    expect(await within(remountedScheduler).findByRole('alert')).toHaveTextContent(
      /couldn't load scheduler admissions/i
    );
    expectWorkerActionUnavailable(remountedWorkers);
    expectActionUnavailable(remountedScheduler, 'Retry');
    expectActionUnavailable(remountedScheduler, 'Cancel');
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    poisonDom();
  });

  it('verifies cached scheduler admissions per Workspace after route remount', async () => {
    const user = userEvent.setup();
    const workspaceBReread = createDeferred<{ items: unknown[] }>();
    let workspaceAReads = 0;
    let workspaceBReads = 0;
    const listSchedulerAdmissions = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE.id) {
          workspaceAReads += 1;
          return Promise.resolve({ items: [DENIED_ADMISSION] });
        }
        workspaceBReads += 1;
        if (workspaceBReads === 1) return Promise.resolve({ items: [WORKSPACE_B_DENIED] });
        return workspaceBReread.promise;
      });
    const client = makeClient({ 'scheduler.list': listSchedulerAdmissions });
    renderApp('/recovery', client);

    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    await waitFor(() =>
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled()
    );
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    await waitFor(() =>
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled()
    );

    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Needs you' })).toBeInTheDocument();
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await openWorkspacePlace(user, 'Recovery');
    expect(await screen.findByRole('heading', { level: 1, name: 'Recovery' })).toBeInTheDocument();
    await waitFor(() => expect(workspaceAReads).toBeGreaterThan(1));
    const remountedScheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    await waitFor(() =>
      expect(within(remountedScheduler).getByRole('button', { name: 'Retry' })).toBeEnabled()
    );

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() => expect(workspaceBReads).toBe(2));
    await waitFor(() =>
      expect(within(remountedScheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    expectActionUnavailable(remountedScheduler, 'Retry');
    expectActionUnavailable(remountedScheduler, 'Cancel');

    await act(async () => {
      workspaceBReread.reject(new Error('workspace B scheduler reread failed'));
      await Promise.allSettled([workspaceBReread.promise]);
    });
    expect(await within(remountedScheduler).findByRole('alert')).toHaveTextContent(
      /couldn't load scheduler admissions/i
    );
    expectActionUnavailable(remountedScheduler, 'Retry');
    expectActionUnavailable(remountedScheduler, 'Cancel');
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    poisonDom();
  });

  it('filters recovery rows to the selected Workspace and retries with that row lineage after switch', async () => {
    const user = userEvent.setup();
    const workspaceBScheduler = createDeferred<{ items: unknown[] }>();
    const retryInterruptedWorkerCheckpoint = vi.fn().mockResolvedValue(WORKSPACE_B_WORKER_RETRY);
    const listSchedulerAdmissions = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE_B.id) return workspaceBScheduler.promise;
        return Promise.resolve({ items: schedulerItemsFor(workspaceId) });
      });
    const client = makeClient({
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      'scheduler.list': listSchedulerAdmissions,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(workers).queryByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeNull();
    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).queryByText('agent_ops', { exact: true })).toBeNull();
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));

    await waitFor(() =>
      expect(listSchedulerAdmissions.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id }],
        [{ workspaceId: WORKSPACE_B.id }],
      ])
    );
    expect(vi.mocked(client.operations['recovery.worker-list']).mock.calls).toEqual([[{}], [{}]]);
    expect(
      await within(workers).findByText(WORKSPACE_B_WORKER.diagnosticsSummary)
    ).toBeInTheDocument();
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(workers).queryByText(INSPECT_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(scheduler).queryByText('agent_ops', { exact: true })).toBeNull();
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    const staleRetry = within(scheduler).queryByRole('button', { name: 'Retry' });
    if (staleRetry) {
      await user.click(staleRetry);
    }
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();

    workspaceBScheduler.resolve({ items: [WORKSPACE_B_QUEUED] });
    await waitFor(() =>
      expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
    expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();

    await user.click(workerActionButton(workers));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    const requestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);
    expect(retryInterruptedWorkerCheckpoint.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE_B_WORKER.workspaceId,
          threadId: WORKSPACE_B_WORKER.threadId,
          turnId: WORKSPACE_B_WORKER.turnId,
          requestId,
        },
      ],
    ]);
    poisonDom();
  });

  it('retries and cancels through the typed client then settles from an authoritative refetch', async () => {
    const user = userEvent.setup();
    const workerRead = createDeferred<{ items: unknown[] }>();
    const retryRead = createDeferred<{ items: unknown[] }>();
    const cancelRead = createDeferred<{ items: unknown[] }>();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValueOnce(workerRead.promise);
    const listSchedulerAdmissions = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockReturnValueOnce(retryRead.promise)
      .mockReturnValueOnce(cancelRead.promise);
    const retryInterruptedWorkerCheckpoint = vi.fn().mockResolvedValue(WORKER_RETRY_MUTATION);
    const retrySchedulerAdmission = vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
    const cancelSchedulerAdmission = vi.fn().mockResolvedValue(SCHEDULER_CANCEL_MUTATION);
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'scheduler.list': listSchedulerAdmissions,
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      'scheduler.retry': retrySchedulerAdmission,
      'scheduler.cancel': cancelSchedulerAdmission,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const workerRetry = workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    await user.click(workerRetry);

    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    expect(workerRetry).toBeDisabled();
    await user.click(workerRetry);
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    const workerRequestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);
    expect(retryInterruptedWorkerCheckpoint.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId: workerRequestId,
        },
      ],
    ]);
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));
    expect(
      workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary))
    ).toBeDisabled();
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(screen.queryByText(WORKER_RETRY_MUTATION.turnId)).not.toBeInTheDocument();
    expect(screen.queryByText(WORKER_RETRY_MUTATION.outcome)).not.toBeInTheDocument();

    workerRead.resolve({ items: [INSPECT_WORKER, WORKSPACE_B_WORKER] });
    await waitFor(() =>
      expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull()
    );

    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    const schedulerRetry = within(scheduler).getByRole('button', { name: 'Retry' });
    await user.click(schedulerRetry);

    await waitFor(() =>
      expect(retrySchedulerAdmission.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      ])
    );
    expect(schedulerRetry).toBeDisabled();
    await user.click(schedulerRetry);
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(2));
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeDisabled();
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();

    retryRead.resolve({ items: [RETRIED_ADMISSION] });
    await waitFor(() =>
      expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull()
    );
    expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();

    const cancel = within(scheduler).getByRole('button', { name: 'Cancel' });
    await user.click(cancel);

    await waitFor(() =>
      expect(cancelSchedulerAdmission.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, queueEntryId: RETRIED_ADMISSION.queueEntryId }],
      ])
    );
    expect(cancel).toBeDisabled();
    await user.click(cancel);
    expect(cancelSchedulerAdmission).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(3));
    expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeDisabled();

    cancelRead.resolve({ items: [] });
    await waitFor(() =>
      expect(within(scheduler).queryByText('Queued', { exact: true })).toBeNull()
    );
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    expect(cancelSchedulerAdmission).toHaveBeenCalledTimes(1);
    poisonDom();
  });

  it.each([
    {
      name: 'remains eligible',
      items: ALL_WORKERS,
      retryAfterRead: true,
    },
    {
      name: 'is no longer retryable',
      items: [INELIGIBLE_AFTER_RECOVERY, INSPECT_WORKER, WORKSPACE_B_WORKER],
      retryAfterRead: false,
    },
  ])(
    'keeps stale worker retry hidden after recovery_required until the returned row $name',
    async (scenario) => {
      const user = userEvent.setup();
      const recoveryRead = createDeferred<{ items: unknown[] }>();
      const listInterruptedWorkers = vi
        .fn()
        .mockResolvedValueOnce({ items: ALL_WORKERS })
        .mockReturnValue(recoveryRead.promise);
      const retryInterruptedWorkerCheckpoint = vi
        .fn()
        .mockRejectedValue(
          new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
        );
      const client = makeClient({
        'recovery.worker-list': listInterruptedWorkers,
        'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
      expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
      await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
      await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
      expect(workerRetryRequestId(retryInterruptedWorkerCheckpoint)).toEqual(expect.any(String));

      const alert = await within(workers).findByRole('alert');
      expect(within(alert).getByText('Recovery required', { exact: true })).toBeInTheDocument();
      expect(alert).not.toHaveTextContent('recovery-private failure');
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      expect(within(scheduler).queryByRole('alert')).toBeNull();
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

      if (listInterruptedWorkers.mock.calls.length === 1) {
        await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      }
      await waitFor(() => expect(listInterruptedWorkers.mock.calls.length).toBeGreaterThan(1));
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
      expect(vi.mocked(client.operations['scheduler.list']).mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id }],
      ]);

      recoveryRead.resolve({ items: scenario.items });
      if (scenario.retryAfterRead) {
        await waitFor(() =>
          expect(
            workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary))
          ).toBeEnabled()
        );
      } else {
        await waitFor(() =>
          expect(
            workerActionButtons(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary))
          ).toEqual([])
        );
      }
      expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
      expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
      poisonDom();
    }
  );

  it.each([
    {
      name: 'retry failed',
      action: 'Retry',
      label: 'Denied',
      mutate: 'retrySchedulerAdmission' as const,
      code: 'scheduler_admission_retry_failed',
      status: 400,
      message: /couldn't retry scheduler admission/i,
      args: [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
    },
    {
      name: 'cancel failed',
      action: 'Cancel',
      label: 'Queued',
      mutate: 'cancelSchedulerAdmission' as const,
      code: 'scheduler_admission_cancel_failed',
      status: 400,
      message: /couldn't cancel scheduler admission/i,
      args: [{ workspaceId: WORKSPACE.id, queueEntryId: QUEUED_ADMISSION.queueEntryId }],
    },
    {
      name: 'retry access denied',
      action: 'Retry',
      label: 'Denied',
      mutate: 'retrySchedulerAdmission' as const,
      code: 'workspace_access_denied',
      status: 403,
      message: /access denied/i,
      args: [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
    },
  ])(
    'isolates a scheduler $name failure and retries only the admissions read',
    async (scenario) => {
      const user = userEvent.setup();
      const failure = new ApiCallError(scenario.status, 'scheduler-private failure', {
        code: scenario.code,
      });
      const retrySchedulerAdmission =
        scenario.mutate === 'retrySchedulerAdmission'
          ? vi.fn().mockRejectedValue(failure)
          : vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
      const cancelSchedulerAdmission =
        scenario.mutate === 'cancelSchedulerAdmission'
          ? vi.fn().mockRejectedValue(failure)
          : vi.fn().mockResolvedValue(SCHEDULER_CANCEL_MUTATION);
      const client = makeClient({
        'scheduler.retry': retrySchedulerAdmission,
        'scheduler.cancel': cancelSchedulerAdmission,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expect(within(scheduler).getByText(scenario.label, { exact: true })).toBeInTheDocument();

      await user.click(
        within(rowFor(scheduler, scenario.label)).getByRole('button', { name: scenario.action })
      );
      const mutate =
        scenario.mutate === 'retrySchedulerAdmission'
          ? retrySchedulerAdmission
          : cancelSchedulerAdmission;
      await waitFor(() => expect(mutate.mock.calls).toEqual([scenario.args]));

      const alert = await within(scheduler).findByRole('alert');
      expect(alert).toHaveTextContent(scenario.message);
      expect(alert).not.toHaveTextContent('scheduler-private failure');
      expect(within(scheduler).getByText(scenario.label, { exact: true })).toBeInTheDocument();
      expect(within(workers).queryByRole('alert')).toBeNull();
      expect(workerActionButton(workers)).toBeEnabled();

      const workersBefore = vi.mocked(client.operations['recovery.worker-list']).mock.calls.length;
      const schedulerBefore = vi.mocked(client.operations['scheduler.list']).mock.calls.length;
      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(vi.mocked(client.operations['scheduler.list'])).toHaveBeenCalledTimes(
          schedulerBefore + 1
        )
      );
      expect(vi.mocked(client.operations['recovery.worker-list'])).toHaveBeenCalledTimes(
        workersBefore
      );
      expect(retrySchedulerAdmission).toHaveBeenCalledTimes(
        scenario.mutate === 'retrySchedulerAdmission' ? 1 : 0
      );
      expect(cancelSchedulerAdmission).toHaveBeenCalledTimes(
        scenario.mutate === 'cancelSchedulerAdmission' ? 1 : 0
      );
      expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
      expect(client.operations['app.search']).not.toHaveBeenCalled();
      poisonDom();
    }
  );

  it.each([
    {
      name: 'interrupted workers',
      kind: 'load' as const,
      path: '/recovery',
      region: 'Interrupted workers',
      message: /couldn't load interrupted workers/i,
      privateText: 'workers-private failure',
      retryTarget: 'listInterruptedWorkers' as const,
      retainedRegion: 'Scheduler admissions',
      retainedText: 'Denied',
    },
    {
      name: 'scheduler admissions',
      kind: 'load' as const,
      path: '/recovery',
      region: 'Scheduler admissions',
      message: /couldn't load scheduler admissions/i,
      privateText: 'scheduler-private failure',
      retryTarget: 'listSchedulerAdmissions' as const,
      retainedRegion: 'Interrupted workers',
      retainedText: INTERRUPTED_WORKER.diagnosticsSummary,
    },
    {
      name: 'shell search',
      kind: 'search' as const,
      path: '/new',
      region: null,
      message: /couldn't search/i,
      privateText: 'search-private failure',
      retryTarget: 'search' as const,
      retainedRegion: null,
      retainedText: null,
    },
  ])('isolates a safe $name error and retries only that owner', async (scenario) => {
    const user = userEvent.setup();
    const listInterruptedWorkers =
      scenario.retryTarget === 'listInterruptedWorkers'
        ? vi.fn().mockRejectedValue(new Error(scenario.privateText))
        : vi.fn().mockResolvedValue({ items: ALL_WORKERS });
    const listSchedulerAdmissions =
      scenario.retryTarget === 'listSchedulerAdmissions'
        ? vi.fn().mockRejectedValue(new Error(scenario.privateText))
        : vi
            .fn()
            .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
              Promise.resolve({ items: schedulerItemsFor(workspaceId) })
            );
    const search =
      scenario.retryTarget === 'search'
        ? vi.fn().mockRejectedValue(new Error(scenario.privateText))
        : vi.fn().mockResolvedValue({ items: [SEARCH_THREAD] });
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'scheduler.list': listSchedulerAdmissions,
      'app.search': search,
    });
    renderApp(scenario.path, client);

    if (scenario.kind === 'search') {
      expect(
        await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
      ).toBeInTheDocument();
      await submitSearch(user);
    }

    const alert =
      scenario.region === null
        ? await screen.findByRole('alert')
        : await within(await screen.findByRole('region', { name: scenario.region })).findByRole(
            'alert'
          );
    expect(alert).toHaveTextContent(scenario.message);
    expect(alert).not.toHaveTextContent(scenario.privateText);
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeEnabled();

    if (scenario.retainedRegion && scenario.retainedText) {
      expect(
        within(screen.getByRole('region', { name: scenario.retainedRegion })).getByText(
          scenario.retainedText,
          { exact: true }
        )
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole('region', { name: scenario.retainedRegion })).queryByRole('alert')
      ).toBeNull();
    } else if (scenario.kind === 'search') {
      expect(screen.getByRole('dialog', { name: 'Search' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Interrupted workers' })).toBeNull();
    } else {
      expect(
        screen.getByRole('heading', { level: 1, name: 'What can we get done?' })
      ).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Interrupted workers' })).toBeNull();
    }

    const workersBefore = listInterruptedWorkers.mock.calls.length;
    const schedulerBefore = listSchedulerAdmissions.mock.calls.length;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    if (scenario.retryTarget === 'listInterruptedWorkers') {
      await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(workersBefore + 1));
      expect(listSchedulerAdmissions).toHaveBeenCalledTimes(schedulerBefore);
      expect(search).not.toHaveBeenCalled();
    } else if (scenario.retryTarget === 'listSchedulerAdmissions') {
      await waitFor(() =>
        expect(listSchedulerAdmissions).toHaveBeenCalledTimes(schedulerBefore + 1)
      );
      expect(listInterruptedWorkers).toHaveBeenCalledTimes(workersBefore);
      expect(search).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(search.mock.calls).toEqual([[{ query: SEARCH_QUERY }], [{ query: SEARCH_QUERY }]])
      );
      expect(listInterruptedWorkers).not.toHaveBeenCalled();
      expect(listSchedulerAdmissions).not.toHaveBeenCalled();
    }
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    poisonDom();
  });

  it.each([
    {
      name: 'interrupted workers',
      path: '/recovery',
      region: 'Interrupted workers' as const,
      empty: /no interrupted workers/i,
      emptyOwner: 'listInterruptedWorkers' as const,
      retainedRegion: 'Scheduler admissions' as const,
      retainedText: 'Denied',
      forbidden: ['Retry'] as const,
    },
    {
      name: 'scheduler admissions',
      path: '/recovery',
      region: 'Scheduler admissions' as const,
      empty: /no scheduler admissions/i,
      emptyOwner: 'listSchedulerAdmissions' as const,
      retainedRegion: 'Interrupted workers' as const,
      retainedText: INTERRUPTED_WORKER.diagnosticsSummary,
      forbidden: ['Retry', 'Cancel'] as const,
    },
    {
      name: 'search',
      path: '/new',
      region: null,
      empty: /no matching names/i,
      emptyOwner: 'search' as const,
      retainedRegion: null,
      retainedText: null,
      forbidden: [] as const,
    },
  ])('shows a compact empty state for $name', async (scenario) => {
    const user = userEvent.setup();
    const emptyApp: AppOverrides =
      scenario.emptyOwner === 'listInterruptedWorkers'
        ? { 'recovery.worker-list': vi.fn().mockResolvedValue({ items: [] }) }
        : scenario.emptyOwner === 'listSchedulerAdmissions'
          ? { 'scheduler.list': vi.fn().mockResolvedValue({ items: [] }) }
          : { 'app.search': vi.fn().mockResolvedValue(EMPTY_SEARCH) };
    const client = makeClient(emptyApp);
    renderApp(scenario.path, client);

    if (scenario.region === null) {
      expect(
        await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
      ).toBeInTheDocument();
      await submitSearch(user);
      await waitFor(() =>
        expect(vi.mocked(client.operations['app.search']).mock.calls).toEqual([
          [{ query: SEARCH_QUERY }],
        ])
      );
      expect(await screen.findByText(scenario.empty)).toBeInTheDocument();
      expect(screen.queryByText(SEARCH_THREAD.title)).not.toBeInTheDocument();
      expect(client.operations['recovery.worker-list']).not.toHaveBeenCalled();
      expect(client.operations['scheduler.list']).not.toHaveBeenCalled();
    } else {
      const region = await screen.findByRole('region', { name: scenario.region });
      expect(within(region).getByText(scenario.empty)).toBeInTheDocument();
      for (const name of scenario.forbidden) {
        expect(within(region).queryByRole('button', { name })).toBeNull();
      }
      expect(
        within(screen.getByRole('region', { name: scenario.retainedRegion! })).getByText(
          scenario.retainedText!,
          { exact: true }
        )
      ).toBeInTheDocument();
    }
    poisonDom();
  });

  it('keeps stale rows after a successful mutation when the authoritative refetch fails', async () => {
    const user = userEvent.setup();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockRejectedValue(new Error('workers-private refetch failure'));
    const listSchedulerAdmissions = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({ items: schedulerItemsFor(workspaceId) })
      );
    const retryInterruptedWorkerCheckpoint = vi.fn().mockResolvedValue(WORKER_RETRY_MUTATION);
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'scheduler.list': listSchedulerAdmissions,
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(workers).getByText(INSPECT_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    const schedulerReadsBefore = listSchedulerAdmissions.mock.calls.length;

    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));

    const alert = await within(workers).findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load interrupted workers/i);
    expect(alert).not.toHaveTextContent('workers-private refetch failure');
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(workers).getByText(INSPECT_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(screen.queryByText(WORKER_RETRY_MUTATION.turnId)).not.toBeInTheDocument();
    expect(listSchedulerAdmissions).toHaveBeenCalledTimes(schedulerReadsBefore);
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    expect(
      within(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)).getByRole('button', {
        name: /inspect/i,
      })
    ).toBeEnabled();
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(3));
    expect(listInterruptedWorkers.mock.calls).toEqual([[{}], [{}], [{}]]);
    expect(listSchedulerAdmissions).toHaveBeenCalledTimes(schedulerReadsBefore);
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    expect(client.operations['scheduler.retry']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    expect(
      within(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)).getByRole('button', {
        name: /inspect/i,
      })
    ).toBeEnabled();
    poisonDom();
  });

  it('runs shell-global search on a second live route and across route changes', async () => {
    const user = userEvent.setup();
    let pathname = '';
    const client = makeClient();
    renderApp('/new', client, (next) => {
      pathname = next;
    });

    expect(
      await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
    ).toBeInTheDocument();
    expect(client.operations['recovery.worker-list']).not.toHaveBeenCalled();
    expect(client.operations['scheduler.list']).not.toHaveBeenCalled();

    await submitSearch(user);
    await waitFor(() =>
      expect(vi.mocked(client.operations['app.search']).mock.calls).toEqual([
        [{ query: SEARCH_QUERY }],
      ])
    );
    expect(await screen.findByText(SEARCH_THREAD.title)).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search/i })).toHaveValue(SEARCH_QUERY);
    expect(pathname).toBe('/new');
    poisonDom();

    await user.keyboard('{Escape}{Escape}');
    await user.click(screen.getByRole('button', { name: 'Needs you' }));
    await waitFor(() => expect(pathname).toBe('/needs-you'));
    await submitSearch(user);
    expect(screen.getByRole('searchbox', { name: /search/i })).toHaveValue(SEARCH_QUERY);
    expect(await screen.findByText(SEARCH_THREAD.title)).toBeInTheDocument();
    expect(vi.mocked(client.operations['app.search']).mock.calls).toEqual([
      [{ query: SEARCH_QUERY }],
      [{ query: SEARCH_QUERY }],
    ]);
    expect(client.operations['recovery.worker-list']).not.toHaveBeenCalled();
    poisonDom();
  });

  it('keeps scheduler actions locked after a successful retry when the authoritative refetch fails', async () => {
    const user = userEvent.setup();
    const listSchedulerAdmissions = vi
      .fn()
      .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
      .mockRejectedValue(new Error('scheduler-private refetch failure'));
    const retrySchedulerAdmission = vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
    const client = makeClient({
      'scheduler.list': listSchedulerAdmissions,
      'scheduler.retry': retrySchedulerAdmission,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    const workersReadsBefore = vi.mocked(client.operations['recovery.worker-list']).mock.calls
      .length;
    await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(2));

    const alert = await within(scheduler).findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load scheduler admissions/i);
    expect(alert).not.toHaveTextContent('scheduler-private refetch failure');
    expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    expect(workerActionButton(workers)).toBeEnabled();
    expect(within(workers).queryByRole('alert')).toBeNull();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(3));
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    expect(vi.mocked(client.operations['recovery.worker-list'])).toHaveBeenCalledTimes(
      workersReadsBefore
    );
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    poisonDom();
  });

  it('keeps worker actions locked after recovery_required when the authoritative refetch fails', async () => {
    const user = userEvent.setup();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockRejectedValue(new Error('workers-private refetch failure'));
    const retryInterruptedWorkerCheckpoint = vi
      .fn()
      .mockRejectedValue(
        new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
      );
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));

    const alert = await within(workers).findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load interrupted workers|recovery required/i);
    expect(alert).not.toHaveTextContent('recovery-private failure');
    expect(alert).not.toHaveTextContent('workers-private refetch failure');
    expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    expect(
      within(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)).getByRole('button', {
        name: /inspect/i,
      })
    ).toBeEnabled();
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(3));
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    poisonDom();
  });

  it('scopes an uncertain worker failure and retries the exact same requestId', async () => {
    const user = userEvent.setup();
    const retryInterruptedWorkerCheckpoint = vi
      .fn()
      .mockRejectedValue(new Error('worker-private failure'));
    const client = makeClient({ 'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const scheduler = screen.getByRole('region', { name: 'Scheduler admissions' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    const requestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);
    const workersReads = vi.mocked(client.operations['recovery.worker-list']).mock.calls.length;

    const alert = await within(workers).findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't (release|retry)/i);
    expect(alert).not.toHaveTextContent('worker-private failure');
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(2));
    expect(retryInterruptedWorkerCheckpoint.mock.calls[1]).toEqual(
      retryInterruptedWorkerCheckpoint.mock.calls[0]
    );
    expect(retryInterruptedWorkerCheckpoint.mock.calls[1]?.[0].requestId).toEqual(requestId);
    expect(vi.mocked(client.operations['recovery.worker-list'])).toHaveBeenCalledTimes(
      workersReads
    );
    poisonDom();
  });

  it.each([
    {
      name: 'recovery_required',
      settle: async (deferred: ReturnType<typeof createDeferred<unknown>>) => {
        deferred.reject(
          new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
        );
        await deferred.promise.catch(() => undefined);
      },
      forbidden: ['Recovery required', 'recovery-private failure'],
    },
    {
      name: 'successful release plus refetch failure',
      settle: async (deferred: ReturnType<typeof createDeferred<unknown>>) => {
        deferred.resolve(WORKER_RETRY_MUTATION);
        await deferred.promise;
      },
      forbidden: [
        WORKER_RETRY_MUTATION.turnId,
        WORKER_RETRY_MUTATION.outcome,
        "Couldn't load interrupted workers.",
        'workers-private refetch failure',
      ],
    },
    {
      name: 'generic worker failure',
      settle: async (deferred: ReturnType<typeof createDeferred<unknown>>) => {
        deferred.reject(new Error('worker-private failure'));
        await deferred.promise.catch(() => undefined);
      },
      forbidden: ["Couldn't retry interrupted worker.", 'worker-private failure'],
    },
  ])(
    'does not apply old-Workspace $name callbacks to a newly selected Workspace',
    async (scenario) => {
      const user = userEvent.setup();
      const mutation = createDeferred<unknown>();
      const retryInterruptedWorkerCheckpoint = vi.fn().mockReturnValue(mutation.promise);
      const listInterruptedWorkers = vi
        .fn()
        .mockResolvedValueOnce({ items: ALL_WORKERS })
        .mockResolvedValueOnce({ items: ALL_WORKERS })
        .mockRejectedValue(new Error('workers-private refetch failure'));
      const client = makeClient({
        'recovery.worker-list': listInterruptedWorkers,
        'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
      await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      await waitFor(() =>
        expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
      );
      expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();

      await act(async () => {
        await scenario.settle(mutation);
      });

      expect(screen.queryByRole('alert')).toBeNull();
      for (const text of scenario.forbidden) {
        expect(screen.queryByText(text)).not.toBeInTheDocument();
      }
      expect(
        workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
      ).toBeEnabled();
      expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
      poisonDom();
    }
  );

  it('does not apply old-Workspace scheduler error callbacks to a newly selected Workspace', async () => {
    const user = userEvent.setup();
    const mutation = createDeferred<unknown>();
    const retrySchedulerAdmission = vi.fn().mockReturnValue(mutation.promise);
    const client = makeClient({ 'scheduler.retry': retrySchedulerAdmission });
    renderApp('/recovery', client);

    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1));

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
    expect(within(scheduler).queryByRole('alert')).toBeNull();

    await act(async () => {
      mutation.reject(
        new ApiCallError(400, 'scheduler-private failure', {
          code: 'scheduler_admission_retry_failed',
        })
      );
      await mutation.promise.catch(() => undefined);
    });

    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(screen.queryByText("Couldn't retry scheduler admission.")).not.toBeInTheDocument();
    expect(screen.queryByText('scheduler-private failure')).not.toBeInTheDocument();
    expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    poisonDom();
  });

  it('keeps a null-diagnostics interrupted worker visible and inspect-only with truthful action copy', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      'recovery.worker-list': vi.fn().mockResolvedValue({
        items: [NULL_DIAGNOSTICS_WORKER, INTERRUPTED_WORKER, WORKSPACE_B_WORKER],
      }),
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    expect(within(workers).getByText(NULL_DIAGNOSTICS_WORKER.checkpointId)).toBeInTheDocument();
    const inspectRow = rowFor(workers, NULL_DIAGNOSTICS_WORKER.checkpointId);
    expect(workerActionButtons(inspectRow)).toHaveLength(0);
    await user.click(within(inspectRow).getByRole('button', { name: /inspect/i }));
    expect(inspectRow).toHaveTextContent(NULL_DIAGNOSTICS_WORKER.checkpointId);
    expect(inspectRow).toHaveTextContent(NULL_DIAGNOSTICS_WORKER.turnId);
    expect(inspectRow).toHaveTextContent(NULL_DIAGNOSTICS_WORKER.stage);
    expect(inspectRow).toHaveTextContent(NULL_DIAGNOSTICS_WORKER.contextDigest as string);
    expect(inspectRow).toHaveTextContent(NULL_DIAGNOSTICS_WORKER.stopReason as string);
    expect(inspectRow).toHaveTextContent('Inspect interrupted worker evidence');
    expect(inspectRow).toHaveTextContent('Ask the user how to recover this worker turn');
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();

    const retryRow = rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary);
    expect(within(retryRow).getByRole('button', { name: WORKER_RELEASE_ACTION })).toBeEnabled();
    expect(within(retryRow).queryByRole('button', { name: 'Retry' })).toBeNull();
    await user.click(within(retryRow).getByRole('button', { name: /inspect/i }));
    expect(retryRow).toHaveTextContent('Retry interrupted worker turn');
    poisonDom();
  });

  it('opens an item search hit at its exact message and keeps the owning Thread name visible', async () => {
    const client = makeClient({
      'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_ITEM] }),
      'conversation.navigation': vi.fn().mockResolvedValue(searchNavigation()),
    });
    renderApp(`/search?q=${SEARCH_QUERY}`, client);

    const main = await screen.findByRole('main', { name: 'Workspace' });
    const link = await within(main).findByRole('link', { name: /pricing research thread/i });
    expect(link).toHaveAttribute(
      'href',
      `/w/${WORKSPACE.id}/t/${SEARCH_ITEM.threadId}?item=${SEARCH_ITEM.id}`
    );
    expect(link).toHaveTextContent(SEARCH_ITEM.title);
    poisonDom();
  });

  it('places a long message preview after clicking its search hit', async () => {
    const user = userEvent.setup();
    const owner = { kind: 'workspace' as const, workspaceId: WORKSPACE.id };
    const previewItem = {
      id: SEARCH_LONG_ITEM.id,
      turnId: SEARCH_ITEM_TURN_ID,
      type: 'assistant-message' as const,
      placement: 'narrative' as const,
      status: 'completed' as const,
      createdAt: TIMESTAMP,
      completedAt: TIMESTAMP,
      actor: null,
      detail: {
        kind: 'preview' as const,
        text: SEARCH_LONG_TEXT,
        field: 'text' as const,
        sizeBytes: 5_000,
        side: 'head' as const,
        truncated: true,
      },
      steer: null,
    };
    const run = {
      id: SEARCH_ITEM_TURN_ID,
      admissionOrder: 1,
      status: 'completed' as const,
      triggerActor: { kind: 'user' as const, id: SEARCH_VIEWER_ID },
      agentId: null,
      triggerSource: null,
      startedAt: TIMESTAMP,
      completedAt: TIMESTAMP,
      durationMs: 60_000,
      error: null,
      long: false,
      narrative: [previewItem],
      plan: null,
      noteItemIds: [],
      finalItemId: SEARCH_LONG_ITEM.id,
      narrativeCursor: null,
      statistics: {
        steps: 0,
        failedStepCount: 0,
        failedCommandCount: 0,
        filesChanged: 0,
        messages: 1,
        itemCounts: {},
        coverage: 'complete' as const,
      },
      interruptedBy: { visibility: 'available' as const, actor: null },
      restrictedReferences: false,
    };
    const timelinePage = ThreadTimelineResponseSchema.parse({
      workspaceId: WORKSPACE.id,
      threadId: SEARCH_ITEM.threadId,
      view: 'runs',
      runs: [run],
      items: [],
      beforeCursor: null,
      afterCursor: null,
      itemWindow: {
        turnId: SEARCH_ITEM_TURN_ID,
        items: [previewItem],
        beforeCursor: null,
        afterCursor: null,
      },
      anchor: { turnId: SEARCH_ITEM_TURN_ID, itemId: SEARCH_LONG_ITEM.id },
      catchUpAnchor: null,
      earlierUnread: null,
      digest: { lines: [], coverage: 'complete' },
      restrictedReferences: false,
    });
    const itemPage = ThreadTimelineResponseSchema.parse({
      ...timelinePage,
      view: 'items',
      runs: [],
      items: [previewItem],
      itemWindow: null,
      anchor: null,
    });
    const dashboard = ThreadDashboardResponseSchema.parse({
      thread: SEARCH_THREAD_RECORD,
      viewerUserId: SEARCH_VIEWER_ID,
      participants: [],
      turns: [
        ProductTurnSchema.parse({
          id: SEARCH_ITEM_TURN_ID,
          owner,
          threadId: SEARCH_ITEM.threadId,
          triggerActor: { kind: 'user', id: SEARCH_VIEWER_ID },
          items: [],
          error: null,
          configVersion: null,
          startedAt: TIMESTAMP,
          completedAt: TIMESTAMP,
          durationMs: 60_000,
          status: 'completed',
        }),
      ],
      artifacts: [],
      workStatus: {
        selectedAgentId: null,
        activeTurnStatus: 'completed',
        pendingApprovalCount: 0,
        pendingQuestionCount: 0,
        latestArtifact: null,
      },
      composer: { disabled: false, defaultAgentId: null },
      itemLog: { href: '/api/app/operations/thread.timeline' },
      taskInputs: [],
      pendingRequests: [],
    });
    const timelineRead = vi
      .fn()
      .mockImplementation((input: Parameters<CoreClient['operations']['thread.timeline']>[0]) =>
        Promise.resolve(input.view === 'items' ? itemPage : timelinePage)
      );
    const client = makeClient({
      'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_LONG_ITEM] }),
      'conversation.navigation': vi.fn().mockResolvedValue(searchNavigation()),
      'thread.read': vi.fn().mockResolvedValue(SEARCH_THREAD_RECORD),
      'thread.dashboard': vi.fn().mockResolvedValue(dashboard),
      'thread.timeline': timelineRead,
      'conversation.targets': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE.id,
        threadId: SEARCH_ITEM.threadId,
        targets: [],
        defaultTargetRef: null,
      }),
      'thread.read-state': vi
        .fn()
        .mockResolvedValue({ scope: 'window', readItemIds: [], unreadItemIds: [] }),
      'thread.mark-read': vi.fn().mockResolvedValue({ scope: 'window', acknowledgedItemIds: [] }),
      'artifact.list': vi.fn().mockResolvedValue({ items: [] }),
    });
    let pathname = '';
    const scrolled: HTMLElement[] = [];
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolled.push(this);
    });
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    try {
      renderApp(`/search?q=${SEARCH_QUERY}`, client, (next) => {
        pathname = next;
      });
      const main = await screen.findByRole('main', { name: 'Workspace' });
      const link = await within(main).findByRole('link', { name: /pricing research thread/i });

      await user.click(link);

      await waitFor(() =>
        expect(pathname).toBe(
          `/w/${WORKSPACE.id}/t/${SEARCH_LONG_ITEM.threadId}?item=${SEARCH_LONG_ITEM.id}`
        )
      );
      await waitFor(() =>
        expect(timelineRead.mock.calls[0]?.[0]).toEqual({
          workspaceId: WORKSPACE.id,
          threadId: SEARCH_LONG_ITEM.threadId,
          anchor: { kind: 'item', itemId: SEARCH_LONG_ITEM.id },
        })
      );
      expect(await screen.findByText(SEARCH_LONG_TEXT)).toBeInTheDocument();
      await waitFor(() =>
        expect(
          scrolled.some((element) => element.getAttribute('data-preview') === SEARCH_LONG_ITEM.id)
        ).toBe(true)
      );
      await waitFor(() => {
        const previewRow = scrolled.findLast(
          (element) => element.getAttribute('data-preview') === SEARCH_LONG_ITEM.id
        );
        expect(previewRow).toBeDefined();
        expect(previewRow).toHaveFocus();
      });
      const previewRow = scrolled.findLast(
        (element) => element.getAttribute('data-preview') === SEARCH_LONG_ITEM.id
      );
      expect(previewRow).toHaveTextContent(SEARCH_LONG_TEXT);
      expect(document.querySelectorAll(`[data-preview="${SEARCH_LONG_ITEM.id}"]`)).toHaveLength(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        writable: true,
        value: originalScrollIntoView,
      });
    }
    poisonDom();
  });

  it('retains search-hit workspaceId and selects that Workspace before navigating the exact destination', async () => {
    const user = userEvent.setup();
    const events: string[] = [];
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      if (state.currentWorkspaceId === WORKSPACE_B.id) events.push('workspace');
    });
    let pathname = '';
    const client = makeClient({
      'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_CROSS_WORKSPACE] }),
    });
    renderApp('/new', client, (next) => {
      pathname = next;
      if (next === `/w/${WORKSPACE_B.id}/t/${SEARCH_CROSS_WORKSPACE.id}`) events.push('navigate');
    });

    expect(SEARCH_CROSS_WORKSPACE.workspaceId).toBe(WORKSPACE_B.id);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
    ).toBeInTheDocument();
    await submitSearch(user);
    expect(await screen.findByText(SEARCH_CROSS_WORKSPACE.title)).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: SEARCH_CROSS_WORKSPACE.title }));
    await waitFor(() =>
      expect(pathname).toBe(`/w/${WORKSPACE_B.id}/t/${SEARCH_CROSS_WORKSPACE.id}`)
    );
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE_B.id);
    expect(events).toEqual(['workspace', 'navigate']);
    unsubscribe();
    poisonDom();
  });

  it('settles direct /recovery with zero authorized Workspaces into compact empty states', async () => {
    const client = makeClient(
      {},
      {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
      }
    );
    renderApp('/recovery', client);

    expect(await screen.findByRole('heading', { level: 1, name: 'Recovery' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument()
    );
    expect(screen.getByText(/no interrupted workers/i)).toBeInTheDocument();
    expect(screen.getByText(/no scheduler admissions/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: WORKER_RELEASE_ACTION })).toBeNull();
    expect(client.operations['scheduler.list']).not.toHaveBeenCalled();
    poisonDom();
  });

  it('clears previous search query and results when submitting an empty query', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderApp('/new', client);

    expect(
      await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
    ).toBeInTheDocument();
    await submitSearch(user);
    expect(await screen.findByText(SEARCH_THREAD.title)).toBeInTheDocument();

    const searchbox = screen.getByRole('searchbox', { name: /search/i });
    await user.clear(searchbox);
    await user.keyboard('{Enter}');
    expect(searchbox).toHaveValue('');
    expect(screen.queryByText(SEARCH_THREAD.title)).not.toBeInTheDocument();
    expect(screen.queryByText(/no (search )?results/i)).not.toBeInTheDocument();
    expect(vi.mocked(client.operations['app.search']).mock.calls).toEqual([
      [{ query: SEARCH_QUERY }],
    ]);
    poisonDom();
  });

  it.each([
    {
      name: 'successful worker release',
      mutation: 'worker_success' as const,
      settledWorkers: [ELIGIBLE_PEER_WORKER, INSPECT_WORKER, WORKSPACE_B_WORKER],
    },
    {
      name: 'worker recovery_required',
      mutation: 'recovery_required' as const,
      settledWorkers: [INELIGIBLE_AFTER_STALE_READ, INSPECT_WORKER, WORKSPACE_B_WORKER],
      resolvedText: INELIGIBLE_AFTER_STALE_READ.diagnosticsSummary,
    },
    {
      name: 'successful scheduler retry',
      mutation: 'scheduler_success' as const,
      settledWorkers: ALL_WORKERS,
      resolvedText: 'Queued',
    },
  ])(
    'keeps $name stale through a rejected authoritative refetch then settles from advertised Try again',
    async (scenario) => {
      const user = userEvent.setup();
      const settled = createDeferred<{ items: unknown[] }>();
      const workerMutation =
        scenario.mutation === 'recovery_required'
          ? vi
              .fn()
              .mockRejectedValue(
                new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
              )
          : vi.fn().mockResolvedValue(WORKER_RETRY_MUTATION);
      const initialWorkers =
        scenario.mutation === 'worker_success'
          ? [INTERRUPTED_WORKER, ELIGIBLE_PEER_WORKER, INSPECT_WORKER, WORKSPACE_B_WORKER]
          : ALL_WORKERS;
      const listInterruptedWorkers =
        scenario.mutation === 'scheduler_success'
          ? vi.fn().mockResolvedValue({ items: ALL_WORKERS })
          : vi
              .fn()
              .mockResolvedValueOnce({ items: initialWorkers })
              .mockRejectedValueOnce(new Error('workers-private refetch failure'))
              .mockReturnValue(settled.promise);
      const retrySchedulerAdmission = vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
      const listSchedulerAdmissions =
        scenario.mutation === 'scheduler_success'
          ? vi
              .fn()
              .mockResolvedValueOnce({ items: [DENIED_ADMISSION] })
              .mockRejectedValueOnce(new Error('scheduler-private refetch failure'))
              .mockReturnValue(settled.promise)
          : vi
              .fn()
              .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
                Promise.resolve({ items: schedulerItemsFor(workspaceId) })
              );
      const client = makeClient({
        'recovery.worker-list': listInterruptedWorkers,
        'scheduler.list': listSchedulerAdmissions,
        'recovery.checkpoint-retry': workerMutation,
        'scheduler.retry': retrySchedulerAdmission,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });

      if (scenario.mutation === 'scheduler_success') {
        await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(2));
        const alert = await within(scheduler).findByRole('alert');
        expect(alert).toHaveTextContent(/couldn't load scheduler admissions/i);
        expect(alert).not.toHaveTextContent('scheduler-private refetch failure');
        expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();
        expectActionUnavailable(scheduler, 'Retry');
        expectActionUnavailable(scheduler, 'Cancel');
        expect(workerActionButton(workers)).toBeEnabled();
        expect(within(workers).queryByRole('alert')).toBeNull();
        expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);

        await user.click(within(alert).getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(3));
        expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
        expectActionUnavailable(scheduler, 'Retry');
        expectActionUnavailable(scheduler, 'Cancel');
        expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument();

        settled.resolve({ items: [RETRIED_ADMISSION] });
        await waitFor(() =>
          expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull()
        );
        expect(
          within(scheduler).getByText(scenario.resolvedText, { exact: true })
        ).toBeInTheDocument();
        await waitFor(() => {
          expect(within(scheduler).queryByRole('alert')).toBeNull();
          expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();
          expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
        });
        expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
        expect(workerMutation).not.toHaveBeenCalled();
        poisonDom();
        return;
      }

      await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
      await waitFor(() => expect(workerMutation).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));
      const alert = await within(workers).findByRole('alert');
      expect(alert).toHaveTextContent(/couldn't load interrupted workers|recovery required/i);
      expect(alert).not.toHaveTextContent('workers-private refetch failure');
      expect(alert).not.toHaveTextContent('recovery-private failure');
      expect(alert).not.toHaveTextContent('worker-private failure');
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      if (scenario.mutation === 'worker_success') {
        expectWorkerActionUnavailable(rowFor(workers, ELIGIBLE_PEER_WORKER.diagnosticsSummary));
      }
      expect(within(scheduler).queryByRole('alert')).toBeNull();
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();
      expect(screen.queryByText(WORKER_RETRY_MUTATION.turnId)).not.toBeInTheDocument();
      expect(workerMutation).toHaveBeenCalledTimes(1);

      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(3));
      expect(workerMutation).toHaveBeenCalledTimes(1);
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      if (scenario.mutation === 'worker_success') {
        expectWorkerActionUnavailable(rowFor(workers, ELIGIBLE_PEER_WORKER.diagnosticsSummary));
      }

      settled.resolve({ items: scenario.settledWorkers });
      if (scenario.mutation === 'worker_success') {
        await waitFor(() =>
          expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull()
        );
        expect(within(workers).queryByText(INTERRUPTED_WORKER.checkpointId)).toBeNull();
        await waitFor(() => {
          expect(within(workers).queryByRole('alert')).toBeNull();
          expect(within(workers).queryByText('Recovery required', { exact: true })).toBeNull();
          expect(
            workerActionButton(rowFor(workers, ELIGIBLE_PEER_WORKER.diagnosticsSummary))
          ).toBeEnabled();
        });
        expect(workerActionButtons(rowFor(workers, INSPECT_WORKER.diagnosticsSummary))).toEqual([]);
      } else {
        await waitFor(() =>
          expect(within(workers).getByText(scenario.resolvedText)).toBeInTheDocument()
        );
        await waitFor(() => {
          expect(within(workers).queryByRole('alert')).toBeNull();
          expect(within(workers).queryByText('Recovery required', { exact: true })).toBeNull();
          expect(workerActionButtons(rowFor(workers, scenario.resolvedText))).toEqual([]);
        });
      }
      expect(workerMutation).toHaveBeenCalledTimes(1);
      expect(retrySchedulerAdmission).not.toHaveBeenCalled();
      expect(client.operations['scheduler.cancel']).not.toHaveBeenCalled();
      expect(listSchedulerAdmissions.mock.calls).toEqual([[{ workspaceId: WORKSPACE.id }]]);
      poisonDom();
    }
  );

  it.each([
    {
      name: 'retry',
      action: 'Retry',
      label: 'Denied',
      mutate: 'retrySchedulerAdmission' as const,
      code: 'scheduler_admission_retry_failed',
      args: [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      settledItems: [RETRIED_ADMISSION],
      originGone: 'Denied' as const,
      retryAfterRead: false,
    },
    {
      name: 'cancel',
      action: 'Cancel',
      label: 'Queued',
      mutate: 'cancelSchedulerAdmission' as const,
      code: 'scheduler_admission_cancel_failed',
      args: [{ workspaceId: WORKSPACE.id, queueEntryId: QUEUED_ADMISSION.queueEntryId }],
      settledItems: [DENIED_ADMISSION],
      originGone: 'Queued' as const,
      retryAfterRead: true,
    },
  ])(
    'keeps a scheduler $name row locked after a post-mutation $name failure until the admissions reread',
    async (scenario) => {
      const user = userEvent.setup();
      const settled = createDeferred<{ items: unknown[] }>();
      const failure = new ApiCallError(400, 'scheduler-private failure', { code: scenario.code });
      const retrySchedulerAdmission =
        scenario.mutate === 'retrySchedulerAdmission'
          ? vi.fn().mockRejectedValue(failure)
          : vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
      const cancelSchedulerAdmission =
        scenario.mutate === 'cancelSchedulerAdmission'
          ? vi.fn().mockRejectedValue(failure)
          : vi.fn().mockResolvedValue(SCHEDULER_CANCEL_MUTATION);
      const listSchedulerAdmissions = vi
        .fn()
        .mockResolvedValueOnce({ items: [DENIED_ADMISSION, QUEUED_ADMISSION] })
        .mockReturnValue(settled.promise);
      const client = makeClient({
        'scheduler.list': listSchedulerAdmissions,
        'scheduler.retry': retrySchedulerAdmission,
        'scheduler.cancel': cancelSchedulerAdmission,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      const origin = rowFor(scheduler, scenario.label);
      await user.click(within(origin).getByRole('button', { name: scenario.action }));
      const mutate =
        scenario.mutate === 'retrySchedulerAdmission'
          ? retrySchedulerAdmission
          : cancelSchedulerAdmission;
      await waitFor(() => expect(mutate.mock.calls).toEqual([scenario.args]));
      expect(listSchedulerAdmissions).toHaveBeenCalledTimes(1);

      const alert = await within(scheduler).findByRole('alert');
      expect(alert).toHaveTextContent(
        scenario.mutate === 'retrySchedulerAdmission'
          ? /couldn't retry scheduler admission/i
          : /couldn't cancel scheduler admission/i
      );
      expect(alert).not.toHaveTextContent('scheduler-private failure');
      expect(within(scheduler).getByText(scenario.label, { exact: true })).toBeInTheDocument();
      expectActionUnavailable(origin, scenario.action);
      expectActionUnavailable(origin, 'Cancel');
      expect(within(workers).queryByRole('alert')).toBeNull();
      expect(workerActionButton(workers)).toBeEnabled();

      const staleRetry = within(origin).queryByRole('button', { name: 'Retry' });
      if (staleRetry) await user.click(staleRetry);
      const staleCancel = within(origin).queryByRole('button', { name: 'Cancel' });
      if (staleCancel) await user.click(staleCancel);
      expect(retrySchedulerAdmission).toHaveBeenCalledTimes(
        scenario.mutate === 'retrySchedulerAdmission' ? 1 : 0
      );
      expect(cancelSchedulerAdmission).toHaveBeenCalledTimes(
        scenario.mutate === 'cancelSchedulerAdmission' ? 1 : 0
      );
      expect(mutate.mock.calls).toEqual([scenario.args]);

      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(listSchedulerAdmissions).toHaveBeenCalledTimes(2));
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls).toEqual([scenario.args]);
      expectActionUnavailable(origin, scenario.action);
      expectActionUnavailable(origin, 'Cancel');
      expect(within(scheduler).getByText(scenario.label, { exact: true })).toBeInTheDocument();

      settled.resolve({ items: scenario.settledItems });
      await waitFor(() => {
        expect(within(scheduler).queryByRole('alert')).toBeNull();
        expect(within(scheduler).queryByText(scenario.originGone, { exact: true })).toBeNull();
      });
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls).toEqual([scenario.args]);
      await waitFor(() => {
        if (scenario.retryAfterRead) {
          expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled();
        } else {
          expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();
        }
        expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
      });
      expect(workerActionButton(workers)).toBeEnabled();
      poisonDom();
    }
  );

  it('selects a workspace search hit from authorized discovery then navigates home', async () => {
    const user = userEvent.setup();
    const events: string[] = [];
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      if (state.currentWorkspaceId === SEARCH_WORKSPACE.id) events.push('workspace');
    });
    let pathname = '';
    const client = makeClient({
      'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_WORKSPACE] }),
    });
    renderApp('/new', client, (next) => {
      pathname = next;
      if (next === '/') events.push('navigate');
    });

    expect(SEARCH_WORKSPACE.kind).toBe('workspace');
    expect(SEARCH_WORKSPACE.id).toBe(WORKSPACE_B.id);
    expect(SEARCH_WORKSPACE.title).toBe(WORKSPACE_B.name);
    expect(SEARCH_WORKSPACE.workspaceId).toBeUndefined();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
    ).toBeInTheDocument();
    await waitFor(() => expect(client.operations['workspace.list']).toHaveBeenCalled());
    const discovered = await vi.mocked(client.operations['workspace.list']).mock.results[0]!.value;
    expect(
      discovered.items.map((entry: { workspace: { id: string } }) => entry.workspace.id)
    ).toEqual([WORKSPACE.id, WORKSPACE_B.id]);
    await submitSearch(user);
    expect(
      await screen.findByRole('menuitem', { name: SEARCH_WORKSPACE.title })
    ).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: SEARCH_WORKSPACE.title }));
    await waitFor(() => expect(pathname).toBe('/needs-you'));
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(SEARCH_WORKSPACE.id);
    expect(useWorkspaceStore.getState().currentWorkspaceId).not.toBe(WORKSPACE.id);
    expect(events).toEqual(['workspace', 'navigate']);
    await waitFor(() =>
      expect(vi.mocked(client.operations['conversation.navigation'])).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_B.id,
        limit: 50,
      })
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Needs you' })).toBeInTheDocument();
    unsubscribe();
    poisonDom();
  });

  it('binds Artifact search paths to Workspace and Artifact identity', () => {
    expect(pathForSearchHit(SEARCH_ARTIFACT)).toBe(SEARCH_ARTIFACT_DESTINATION);
    expect(pathForSearchHit({ ...SEARCH_ARTIFACT, workspaceId: undefined })).toBe('/artifacts');
    expect(pathForSearchHit({ ...SEARCH_ARTIFACT, id: '' })).toBe('/artifacts');
  });

  it('selects an Artifact search-hit Workspace and opens that exact preview from a reloadable URL', async () => {
    const user = userEvent.setup();
    const events: string[] = [];
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      if (state.currentWorkspaceId === WORKSPACE_B.id) events.push('workspace');
    });
    let pathname = '';
    const listArtifacts = vi
      .fn()
      .mockImplementation(
        ({ workspaceId }: Parameters<CoreClient['operations']['artifact.list']>[0]) =>
          Promise.resolve({
            items:
              workspaceId === WORKSPACE_B.id
                ? [
                    {
                      id: SEARCH_ARTIFACT.id,
                      kind: 'report',
                      status: 'ready',
                      title: SEARCH_ARTIFACT.title,
                      summary: 'One-page research summary.',
                      version: 1,
                    },
                    SEARCH_ARTIFACT_DISTRACTOR,
                  ]
                : [],
          })
      );
    const getArtifact = vi
      .fn()
      .mockImplementation(
        ({ workspaceId, artifactId }: Parameters<CoreClient['operations']['artifact.read']>[0]) => {
          if (workspaceId === WORKSPACE_B.id && artifactId === SEARCH_ARTIFACT.id) {
            return Promise.resolve(SEARCH_ARTIFACT_RECORD);
          }
          return Promise.reject(new Error(`Artifact not found: ${artifactId}`));
        }
      );
    const listVersions = vi
      .fn()
      .mockImplementation(
        ({
          workspaceId,
          artifactId,
        }: Parameters<CoreClient['operations']['artifact.version-list']>[0]) => {
          if (workspaceId === WORKSPACE_B.id && artifactId === SEARCH_ARTIFACT.id) {
            return Promise.resolve({ items: [SEARCH_ARTIFACT_VERSION] });
          }
          return Promise.reject(new Error(`Artifact history not found: ${artifactId}`));
        }
      );
    const client = makeClient(
      { 'app.search': vi.fn().mockResolvedValue({ items: [SEARCH_ARTIFACT] }) },
      {
        'artifact.list': listArtifacts,
        'artifact.read': getArtifact,
        'artifact.version-list': listVersions,
      }
    );
    renderApp('/new', client, (next) => {
      pathname = next;
      if (next === SEARCH_ARTIFACT_DESTINATION) events.push('navigate');
    });

    expect(SEARCH_ARTIFACT.kind).toBe('artifact');
    expect(SEARCH_ARTIFACT.workspaceId).toBe(WORKSPACE_B.id);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
    ).toBeInTheDocument();
    await submitSearch(user);
    expect(
      await screen.findByRole('menuitem', { name: SEARCH_ARTIFACT.title })
    ).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: SEARCH_ARTIFACT.title }));
    await waitFor(() => expect(pathname).toBe(SEARCH_ARTIFACT_DESTINATION));
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE_B.id);
    expect(events).toEqual(['workspace', 'navigate']);
    await waitFor(() =>
      expect(listArtifacts).toHaveBeenCalledWith({ workspaceId: WORKSPACE_B.id })
    );
    await waitFor(() =>
      expect(getArtifact.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE_B.id, artifactId: SEARCH_ARTIFACT.id }],
      ])
    );
    expect(await screen.findByText(SEARCH_ARTIFACT_BODY)).toBeInTheDocument();
    expect(listVersions.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE_B.id, artifactId: SEARCH_ARTIFACT.id }],
    ]);
    expect(screen.queryByText(SEARCH_ARTIFACT_DISTRACTOR_BODY)).not.toBeInTheDocument();
    expect(screen.queryByText(SEARCH_ARTIFACT_DISTRACTOR.title)).toBeInTheDocument();
    unsubscribe();
    poisonDom();
  });

  it('exposes worker inspection as an accessible disclosure with labeled diagnostic fields', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    const inspectRow = rowFor(workers, INSPECT_WORKER.diagnosticsSummary);
    expectInspectCollapsed(inspectRow);

    await toggleInspect(user, inspectRow);
    expectInspectExpanded(inspectRow);

    await toggleInspect(user, inspectRow);
    expectInspectCollapsed(inspectRow);
    expect(client.operations['recovery.checkpoint-retry']).not.toHaveBeenCalled();
    poisonDom();
  });

  it.each([
    {
      name: 'successful release plus failed authoritative refetch',
      kind: 'success' as const,
    },
    {
      name: 'generic failure frozen for exact request-id replay',
      kind: 'generic' as const,
    },
  ])(
    'keeps peer B disabled after $name and preserves frozen worker A command, origin, and settlement',
    async (scenario) => {
      const user = userEvent.setup();
      const listInterruptedWorkers =
        scenario.kind === 'success'
          ? vi
              .fn()
              .mockResolvedValueOnce({ items: SAME_WORKSPACE_RETRYABLE_WORKERS })
              .mockRejectedValue(new Error('workers-private refetch failure'))
          : vi.fn().mockResolvedValue({ items: SAME_WORKSPACE_RETRYABLE_WORKERS });
      const retryInterruptedWorkerCheckpoint =
        scenario.kind === 'generic'
          ? vi.fn().mockRejectedValue(new Error('worker-private failure'))
          : vi.fn().mockResolvedValue(WORKER_RETRY_MUTATION);
      const client = makeClient({
        'recovery.worker-list': listInterruptedWorkers,
        'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      const originRow = rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary);
      const peerRow = rowFor(workers, ELIGIBLE_PEER_WORKER.diagnosticsSummary);
      expect(workerActionButton(peerRow)).toBeEnabled();
      await user.click(workerActionButton(originRow));
      await waitFor(() =>
        expect(
          workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)
        ).toHaveLength(1)
      );
      const frozenRequestId = workerRetryCallsFor(
        retryInterruptedWorkerCheckpoint,
        INTERRUPTED_WORKER
      )[0]![0].requestId as string;
      expect(frozenRequestId).toEqual(expect.any(String));

      if (scenario.kind === 'success') {
        await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));
        expect(await within(workers).findByRole('alert')).toHaveTextContent(
          /couldn't load interrupted workers/i
        );
      } else {
        const alert = await within(workers).findByRole('alert');
        expect(alert).toHaveTextContent(/couldn't (release|retry)/i);
        expect(alert).not.toHaveTextContent('worker-private failure');
      }
      expectWorkerActionUnavailable(originRow);
      expectWorkerActionUnavailable(peerRow);
      expect(
        workerRetryCallsFor(retryInterruptedWorkerCheckpoint, ELIGIBLE_PEER_WORKER)
      ).toHaveLength(0);
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument();
      const retainedOriginAlert = within(workers).getByRole('alert');

      const frozenACall = [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId: frozenRequestId,
        },
      ];
      if (scenario.kind === 'generic') {
        await user.click(within(retainedOriginAlert).getByRole('button', { name: 'Try again' }));
        await waitFor(() =>
          expect(
            workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER).length
          ).toBeGreaterThan(1)
        );
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual(
          workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER).map(
            () => frozenACall
          )
        );
      } else {
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
          frozenACall,
        ]);
        const reads = listInterruptedWorkers.mock.calls.length;
        await user.click(within(retainedOriginAlert).getByRole('button', { name: 'Try again' }));
        await waitFor(() =>
          expect(listInterruptedWorkers.mock.calls.length).toBeGreaterThan(reads)
        );
        expectWorkerActionUnavailable(originRow);
        expect(
          within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)
        ).toBeInTheDocument();
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
          frozenACall,
        ]);
      }
      expectWorkerActionUnavailable(peerRow);
      expect(
        workerRetryCallsFor(retryInterruptedWorkerCheckpoint, ELIGIBLE_PEER_WORKER)
      ).toHaveLength(0);
      poisonDom();
    }
  );

  it('keeps returning worker A locked until the first authoritative settlement restores eligibility', async () => {
    const user = userEvent.setup();
    const firstARefetch = createDeferred<{ items: unknown[] }>();
    const secondAMutation = createDeferred<unknown>();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockReturnValueOnce(firstARefetch.promise)
      .mockResolvedValue({ items: ALL_WORKERS });
    const retryInterruptedWorkerCheckpoint = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
      )
      .mockReturnValueOnce(secondAMutation.promise);
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    const firstRequestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);
    const frozenACall = [
      {
        workspaceId: WORKSPACE.id,
        threadId: INTERRUPTED_WORKER.threadId,
        turnId: INTERRUPTED_WORKER.turnId,
        requestId: firstRequestId,
      },
    ];
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(2));

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    const returnedRow = rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary);
    expectWorkerActionUnavailable(returnedRow);
    // A disabled React Aria button still receives user-event pointerdown, and the
    // press never completes because a disabled control does not emit click. That
    // sticks usePress and swallows the next real press. The disabled control is
    // the user-visible refusal.
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
      frozenACall,
    ]);

    await act(async () => {
      firstARefetch.resolve({ items: ALL_WORKERS });
      await firstARefetch.promise;
    });

    await waitFor(() =>
      expect(
        workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary))
      ).toBeEnabled()
    );
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(2));
    const secondRequestId = retryInterruptedWorkerCheckpoint.mock.calls[1]?.[0].requestId as string;
    expect(secondRequestId).toEqual(expect.any(String));
    expect(secondRequestId).not.toBe(firstRequestId);
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    poisonDom();
  });

  it('keeps returning scheduler A locked until the first authoritative settlement restores eligibility', async () => {
    const user = userEvent.setup();
    const firstARefetch = createDeferred<{ items: unknown[] }>();
    const secondAMutation = createDeferred<unknown>();
    let workspaceAReads = 0;
    const listSchedulerAdmissions = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE_B.id) {
          return Promise.resolve({ items: [WORKSPACE_B_QUEUED] });
        }
        workspaceAReads += 1;
        if (workspaceAReads === 1) return Promise.resolve({ items: [DENIED_ADMISSION] });
        if (workspaceAReads === 2) return firstARefetch.promise;
        return Promise.resolve({ items: [DENIED_ADMISSION] });
      });
    const retrySchedulerAdmission = vi
      .fn()
      .mockResolvedValueOnce(SCHEDULER_RETRY_MUTATION)
      .mockReturnValueOnce(secondAMutation.promise);
    const client = makeClient({
      'scheduler.list': listSchedulerAdmissions,
      'scheduler.retry': retrySchedulerAdmission,
    });
    renderApp('/recovery', client);

    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(retrySchedulerAdmission.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      ])
    );
    await waitFor(() => expect(workspaceAReads).toBe(2));

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument()
    );
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    const staleRetry = within(scheduler).queryByRole('button', { name: 'Retry' });
    if (staleRetry) await user.click(staleRetry);
    const staleCancel = within(scheduler).queryByRole('button', { name: 'Cancel' });
    if (staleCancel) await user.click(staleCancel);
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    expect(retrySchedulerAdmission.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
    ]);

    await act(async () => {
      firstARefetch.resolve({ items: [DENIED_ADMISSION] });
      await firstARefetch.promise;
    });

    await waitFor(() =>
      expect(within(scheduler).getByRole('button', { name: 'Retry' })).toBeEnabled()
    );
    expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
    await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(retrySchedulerAdmission).toHaveBeenCalledTimes(2));
    expect(retrySchedulerAdmission.mock.calls[1]).toEqual([
      { workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId },
    ]);
    expectActionUnavailable(scheduler, 'Retry');
    expectActionUnavailable(scheduler, 'Cancel');
    poisonDom();
  });

  it('retains Workspace A frozen worker failure and replays the identical requestId after A→B→A', async () => {
    const user = userEvent.setup();
    const retryInterruptedWorkerCheckpoint = vi
      .fn()
      .mockRejectedValue(new Error('worker-private failure'));
    const client = makeClient({ 'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    const requestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);
    const frozenACall = [
      {
        workspaceId: WORKSPACE.id,
        threadId: INTERRUPTED_WORKER.threadId,
        turnId: INTERRUPTED_WORKER.turnId,
        requestId,
      },
    ];
    const originAlert = await within(workers).findByRole('alert');
    expect(originAlert).toHaveTextContent(/couldn't (release|retry)/i);
    expect(originAlert).not.toHaveTextContent('worker-private failure');
    expect(within(originAlert).getByRole('button', { name: 'Try again' })).toBeEnabled();
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(workers).queryByRole('alert')).toBeNull();
    expect(
      workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
    ).toBeEnabled();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    const returnedAlert = within(workers).getByRole('alert');
    expect(returnedAlert).toHaveTextContent(/couldn't (release|retry)/i);
    expect(returnedAlert).not.toHaveTextContent('worker-private failure');
    const tryAgain = await within(returnedAlert).findByRole('button', { name: 'Try again' });
    expect(tryAgain).toBeEnabled();
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    expect(retryInterruptedWorkerCheckpoint.mock.calls).toEqual([frozenACall]);

    await user.click(tryAgain);
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(2));
    expect(retryInterruptedWorkerCheckpoint.mock.calls).toEqual([frozenACall, frozenACall]);
    expect(retryInterruptedWorkerCheckpoint.mock.calls[1]?.[0].requestId).toEqual(requestId);
    poisonDom();
  });

  it('settles an in-flight Workspace A worker release against A only while B is selected', async () => {
    const user = userEvent.setup();
    const mutation = createDeferred<unknown>();
    const listInterruptedWorkers = vi
      .fn()
      .mockResolvedValueOnce({ items: ALL_WORKERS })
      .mockResolvedValue({ items: [INSPECT_WORKER, WORKSPACE_B_WORKER] });
    const retryInterruptedWorkerCheckpoint = vi.fn().mockReturnValue(mutation.promise);
    const client = makeClient({
      'recovery.worker-list': listInterruptedWorkers,
      'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
    });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1));
    const requestId = workerRetryRequestId(retryInterruptedWorkerCheckpoint);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
    ).toBeEnabled();

    await act(async () => {
      mutation.resolve(WORKER_RETRY_MUTATION);
      await mutation.promise;
    });
    await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument();
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(
      workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
    ).toBeEnabled();
    expect(screen.queryByText(WORKER_RETRY_MUTATION.turnId)).not.toBeInTheDocument();
    expect(screen.queryByText(WORKER_RETRY_MUTATION.outcome)).not.toBeInTheDocument();
    expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(1);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(workers).getByText(INSPECT_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(workers).queryByRole('alert')).toBeNull();
    expect(workerActionButtons(rowFor(workers, INSPECT_WORKER.diagnosticsSummary))).toEqual([]);
    expect(listInterruptedWorkers.mock.calls).toEqual([[{}], [{}], [{}], [{}]]);
    expect(retryInterruptedWorkerCheckpoint.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId,
        },
      ],
    ]);
    poisonDom();
  });

  it.each([
    {
      name: 'generic retry failure after A→B→A',
      mode: 'failure' as const,
    },
    {
      name: 'successful settlement while B is selected',
      mode: 'settlement' as const,
    },
  ])('preserves Workspace A scheduler $name', async (scenario) => {
    const user = userEvent.setup();
    const mutation = createDeferred<unknown>();
    let workspaceAReads = 0;
    const listSchedulerAdmissions = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE_B.id) {
          return Promise.resolve({ items: [WORKSPACE_B_QUEUED] });
        }
        workspaceAReads += 1;
        if (workspaceAReads === 1) return Promise.resolve({ items: [DENIED_ADMISSION] });
        if (scenario.mode === 'settlement' && workspaceAReads >= 2) {
          return Promise.resolve({ items: [RETRIED_ADMISSION] });
        }
        return Promise.resolve({ items: [DENIED_ADMISSION] });
      });
    const retrySchedulerAdmission =
      scenario.mode === 'failure'
        ? vi.fn().mockRejectedValue(
            new ApiCallError(400, 'scheduler-private failure', {
              code: 'scheduler_admission_retry_failed',
            })
          )
        : vi.fn().mockReturnValue(mutation.promise);
    const client = makeClient({
      'scheduler.list': listSchedulerAdmissions,
      'scheduler.retry': retrySchedulerAdmission,
    });
    renderApp('/recovery', client);

    const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
    const workers = screen.getByRole('region', { name: 'Interrupted workers' });
    await user.click(within(scheduler).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(retrySchedulerAdmission.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      ])
    );

    if (scenario.mode === 'failure') {
      const originAlert = await within(scheduler).findByRole('alert');
      expect(originAlert).toHaveTextContent(/couldn't retry scheduler admission/i);
      expect(originAlert).not.toHaveTextContent('scheduler-private failure');
      expect(within(originAlert).getByRole('button', { name: 'Try again' })).toBeEnabled();
      expectActionUnavailable(scheduler, 'Retry');
      expect(workerActionButton(workers)).toBeEnabled();

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      await waitFor(() =>
        expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
      );
      expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
      expect(within(scheduler).queryByRole('alert')).toBeNull();
      expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
      await waitFor(() =>
        expect(within(scheduler).getByText('Denied', { exact: true })).toBeInTheDocument()
      );
      const returnedAlert = within(scheduler).getByRole('alert');
      expect(returnedAlert).toHaveTextContent(/couldn't retry scheduler admission/i);
      expect(returnedAlert).not.toHaveTextContent('scheduler-private failure');
      const tryAgain = within(returnedAlert).getByRole('button', { name: 'Try again' });
      expect(tryAgain).toBeEnabled();
      expectActionUnavailable(scheduler, 'Retry');
      expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);
      const aReadsBeforeRetry = listSchedulerAdmissions.mock.calls.filter(
        ([{ workspaceId }]) => workspaceId === WORKSPACE.id
      ).length;

      await user.click(tryAgain);
      await waitFor(() =>
        expect(
          listSchedulerAdmissions.mock.calls.filter(
            ([{ workspaceId }]) => workspaceId === WORKSPACE.id
          ).length
        ).toBe(aReadsBeforeRetry + 1)
      );
      expect(retrySchedulerAdmission.mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      ]);
      expectActionUnavailable(scheduler, 'Retry');
      poisonDom();
      return;
    }

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
    );
    expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await act(async () => {
      mutation.resolve(SCHEDULER_RETRY_MUTATION);
      await mutation.promise;
    });
    await waitFor(() =>
      expect(
        listSchedulerAdmissions.mock.calls.filter(
          ([{ workspaceId }]) => workspaceId === WORKSPACE.id
        ).length
      ).toBe(2)
    );
    expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument();
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(retrySchedulerAdmission).toHaveBeenCalledTimes(1);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument()
    );
    expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
    expect(within(scheduler).queryByRole('alert')).toBeNull();
    expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();
    await waitFor(() =>
      expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled()
    );
    expect(retrySchedulerAdmission.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
    ]);
    poisonDom();
  });

  it('allows an independent Workspace B worker release while Workspace A remains unsettled', async () => {
    const user = userEvent.setup();
    const pendingA = createDeferred<typeof WORKER_RETRY_MUTATION>();
    const retryInterruptedWorkerCheckpoint = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        workspaceId === WORKSPACE.id ? pendingA.promise : Promise.resolve(WORKSPACE_B_WORKER_RETRY)
      );
    const client = makeClient({ 'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint });
    renderApp('/recovery', client);

    const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
    await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
    await waitFor(() =>
      expect(
        workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)
      ).toHaveLength(1)
    );
    const aRequestId = workerRetryCallsFor(
      retryInterruptedWorkerCheckpoint,
      INTERRUPTED_WORKER
    )[0]![0].requestId as string;
    expect(aRequestId).toEqual(expect.any(String));
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(workers).queryByRole('alert')).toBeNull();
    const bAction = workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary));
    expect(bAction).toBeEnabled();

    await user.click(bAction);
    await waitFor(() =>
      expect(
        workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)
      ).toHaveLength(1)
    );
    const bRequestId = workerRetryCallsFor(
      retryInterruptedWorkerCheckpoint,
      WORKSPACE_B_WORKER
    )[0]![0].requestId as string;
    expect(bRequestId).toEqual(expect.any(String));
    expect(bRequestId).not.toBe(aRequestId);
    expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId: aRequestId,
        },
      ],
    ]);
    expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
      [
        {
          workspaceId: WORKSPACE_B.id,
          threadId: WORKSPACE_B_WORKER.threadId,
          turnId: WORKSPACE_B_WORKER.turnId,
          requestId: bRequestId,
        },
      ],
    ]);
    await waitFor(() => expect(client.operations['recovery.worker-list']).toHaveBeenCalledTimes(3));
    expect(within(workers).queryByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeNull();
    expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    await waitFor(() =>
      expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument()
    );
    expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
    expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId: aRequestId,
        },
      ],
    ]);
    poisonDom();
  });

  it.each([
    {
      name: 'success',
      mode: 'success' as const,
    },
    {
      name: 'generic failure',
      mode: 'generic' as const,
    },
    {
      name: 'recovery_required failure',
      mode: 'recovery' as const,
    },
  ])(
    'closes a pending Workspace A worker $name after Workspace B starts and completes an independent release',
    async (scenario) => {
      const user = userEvent.setup();
      const pendingA = createDeferred<unknown>();
      const pendingB = createDeferred<unknown>();
      const aSettlement = createDeferred<{ items: unknown[] }>();
      let workerReads = 0;
      const listInterruptedWorkers = vi.fn().mockImplementation(() => {
        workerReads += 1;
        if (scenario.mode !== 'generic' && workerReads >= 4) return aSettlement.promise;
        return Promise.resolve({ items: ALL_WORKERS });
      });
      const retryInterruptedWorkerCheckpoint = vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
          workspaceId === WORKSPACE.id ? pendingA.promise : pendingB.promise
        );
      const client = makeClient({
        'recovery.worker-list': listInterruptedWorkers,
        'recovery.checkpoint-retry': retryInterruptedWorkerCheckpoint,
      });
      renderApp('/recovery', client);

      const workers = await screen.findByRole('region', { name: 'Interrupted workers' });
      await user.click(workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)));
      await waitFor(() =>
        expect(
          workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)
        ).toHaveLength(1)
      );
      const aRequestId = workerRetryCallsFor(
        retryInterruptedWorkerCheckpoint,
        INTERRUPTED_WORKER
      )[0]![0].requestId as string;
      expect(aRequestId).toEqual(expect.any(String));
      const frozenACall = [
        {
          workspaceId: WORKSPACE.id,
          threadId: INTERRUPTED_WORKER.threadId,
          turnId: INTERRUPTED_WORKER.turnId,
          requestId: aRequestId,
        },
      ];
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      await waitFor(() =>
        expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument()
      );
      const bAction = workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary));
      expect(bAction).toBeEnabled();
      await user.click(bAction);
      await waitFor(() =>
        expect(
          workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)
        ).toHaveLength(1)
      );
      const bRequestId = workerRetryCallsFor(
        retryInterruptedWorkerCheckpoint,
        WORKSPACE_B_WORKER
      )[0]![0].requestId as string;
      expect(bRequestId).toEqual(expect.any(String));
      expect(bRequestId).not.toBe(aRequestId);
      const frozenBCall = [
        {
          workspaceId: WORKSPACE_B.id,
          threadId: WORKSPACE_B_WORKER.threadId,
          turnId: WORKSPACE_B_WORKER.turnId,
          requestId: bRequestId,
        },
      ];
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
        frozenACall,
      ]);
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
        frozenBCall,
      ]);

      await act(async () => {
        pendingB.resolve(WORKSPACE_B_WORKER_RETRY);
        await pendingB.promise;
      });
      await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(3));
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expect(within(workers).queryByRole('alert')).toBeNull();
      expect(
        workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
      ).toBeEnabled();
      expect(screen.queryByText(WORKER_RETRY_MUTATION.turnId)).not.toBeInTheDocument();
      expect(screen.queryByText(WORKSPACE_B_WORKER_RETRY.turnId)).not.toBeInTheDocument();

      if (scenario.mode === 'success') {
        await act(async () => {
          pendingA.resolve(WORKER_RETRY_MUTATION);
          await pendingA.promise;
        });
        await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(4));
        expect(listInterruptedWorkers.mock.calls).toEqual([[{}], [{}], [{}], [{}]]);
        expect(
          within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)
        ).toBeInTheDocument();
        expect(within(workers).queryByRole('alert')).toBeNull();
        expect(
          workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
        ).toBeEnabled();
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
          frozenACall,
        ]);
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
          frozenBCall,
        ]);

        act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
        await waitFor(() =>
          expect(
            within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)
          ).toBeInTheDocument()
        );
        expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
        expect(within(workers).queryByRole('alert')).toBeNull();

        await act(async () => {
          aSettlement.resolve({ items: ALL_WORKERS });
          await aSettlement.promise;
        });
        await waitFor(() =>
          expect(
            workerActionButton(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary))
          ).toBeEnabled()
        );
        expect(within(workers).queryByRole('alert')).toBeNull();
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
          frozenACall,
        ]);
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
          frozenBCall,
        ]);
        expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(2);
        poisonDom();
        return;
      }

      await act(async () => {
        if (scenario.mode === 'recovery') {
          pendingA.reject(
            new ApiCallError(409, 'recovery-private failure', { code: 'recovery_required' })
          );
        } else {
          pendingA.reject(new Error('worker-private failure'));
        }
        await pendingA.promise.catch(() => undefined);
      });

      if (scenario.mode === 'recovery') {
        await waitFor(() => expect(listInterruptedWorkers).toHaveBeenCalledTimes(4));
        expect(listInterruptedWorkers.mock.calls).toEqual([[{}], [{}], [{}], [{}]]);
      } else {
        expect(listInterruptedWorkers).toHaveBeenCalledTimes(3);
      }
      expect(within(workers).getByText(WORKSPACE_B_WORKER.diagnosticsSummary)).toBeInTheDocument();
      expect(within(workers).queryByRole('alert')).toBeNull();
      expect(within(workers).queryByText('Recovery required', { exact: true })).toBeNull();
      expect(screen.queryByText('worker-private failure')).not.toBeInTheDocument();
      expect(screen.queryByText('recovery-private failure')).not.toBeInTheDocument();
      expect(
        workerActionButton(rowFor(workers, WORKSPACE_B_WORKER.diagnosticsSummary))
      ).toBeEnabled();
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
        frozenACall,
      ]);
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
        frozenBCall,
      ]);

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
      await waitFor(() =>
        expect(within(workers).getByText(INTERRUPTED_WORKER.diagnosticsSummary)).toBeInTheDocument()
      );
      const returnedAlert = await within(workers).findByRole('alert');
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      expect(returnedAlert).not.toHaveTextContent('worker-private failure');
      expect(returnedAlert).not.toHaveTextContent('recovery-private failure');
      const staleRetry = workerActionButtons(
        rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary)
      )[0];
      if (staleRetry) await user.click(staleRetry);
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
        frozenACall,
      ]);
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
        frozenBCall,
      ]);

      if (scenario.mode === 'recovery') {
        expect(returnedAlert).toHaveTextContent('Recovery required');
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
          frozenACall,
        ]);
        expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
          frozenBCall,
        ]);
        expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
        poisonDom();
        return;
      }

      expect(returnedAlert).toHaveTextContent(/couldn't (release|retry)/i);
      await user.click(await within(returnedAlert).findByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(retryInterruptedWorkerCheckpoint).toHaveBeenCalledTimes(3));
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, INTERRUPTED_WORKER)).toEqual([
        frozenACall,
        frozenACall,
      ]);
      expect(workerRetryCallsFor(retryInterruptedWorkerCheckpoint, WORKSPACE_B_WORKER)).toEqual([
        frozenBCall,
      ]);
      expect(retryInterruptedWorkerCheckpoint.mock.calls[2]?.[0].requestId).toEqual(aRequestId);
      expectWorkerActionUnavailable(rowFor(workers, INTERRUPTED_WORKER.diagnosticsSummary));
      poisonDom();
    }
  );

  it.each([
    {
      name: 'retry success',
      mode: 'success' as const,
      action: 'Retry',
      aLabel: 'Denied',
      mutate: 'retrySchedulerAdmission' as const,
      aArgs: [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      bArgs: [{ workspaceId: WORKSPACE_B.id, queueEntryId: WORKSPACE_B_DENIED.queueEntryId }],
      aInitial: [DENIED_ADMISSION, QUEUED_ADMISSION],
      bInitial: [WORKSPACE_B_DENIED],
      bSettled: [WORKSPACE_B_DENIED_RETRIED],
      aSettled: [RETRIED_ADMISSION, QUEUED_ADMISSION],
      originGone: 'Denied' as const,
      errorMessage: /couldn't retry scheduler admission/i,
      errorCode: 'scheduler_admission_retry_failed',
    },
    {
      name: 'retry failure',
      mode: 'failure' as const,
      action: 'Retry',
      aLabel: 'Denied',
      mutate: 'retrySchedulerAdmission' as const,
      aArgs: [{ workspaceId: WORKSPACE.id, queueEntryId: DENIED_ADMISSION.queueEntryId }],
      bArgs: [{ workspaceId: WORKSPACE_B.id, queueEntryId: WORKSPACE_B_DENIED.queueEntryId }],
      aInitial: [DENIED_ADMISSION, QUEUED_ADMISSION],
      bInitial: [WORKSPACE_B_DENIED],
      bSettled: [WORKSPACE_B_DENIED_RETRIED],
      aSettled: [DENIED_ADMISSION, QUEUED_ADMISSION],
      originGone: 'Denied' as const,
      errorMessage: /couldn't retry scheduler admission/i,
      errorCode: 'scheduler_admission_retry_failed',
    },
    {
      name: 'cancel success',
      mode: 'success' as const,
      action: 'Cancel',
      aLabel: 'Queued',
      mutate: 'cancelSchedulerAdmission' as const,
      aArgs: [{ workspaceId: WORKSPACE.id, queueEntryId: QUEUED_ADMISSION.queueEntryId }],
      bArgs: [{ workspaceId: WORKSPACE_B.id, queueEntryId: WORKSPACE_B_QUEUED.queueEntryId }],
      aInitial: [DENIED_ADMISSION, QUEUED_ADMISSION],
      bInitial: [WORKSPACE_B_QUEUED],
      bSettled: [] as unknown[],
      aSettled: [DENIED_ADMISSION],
      originGone: 'Queued' as const,
      errorMessage: /couldn't cancel scheduler admission/i,
      errorCode: 'scheduler_admission_cancel_failed',
    },
    {
      name: 'cancel failure',
      mode: 'failure' as const,
      action: 'Cancel',
      aLabel: 'Queued',
      mutate: 'cancelSchedulerAdmission' as const,
      aArgs: [{ workspaceId: WORKSPACE.id, queueEntryId: QUEUED_ADMISSION.queueEntryId }],
      bArgs: [{ workspaceId: WORKSPACE_B.id, queueEntryId: WORKSPACE_B_QUEUED.queueEntryId }],
      aInitial: [DENIED_ADMISSION, QUEUED_ADMISSION],
      bInitial: [WORKSPACE_B_QUEUED],
      bSettled: [] as unknown[],
      aSettled: [DENIED_ADMISSION, QUEUED_ADMISSION],
      originGone: 'Queued' as const,
      errorMessage: /couldn't cancel scheduler admission/i,
      errorCode: 'scheduler_admission_cancel_failed',
    },
  ])(
    'closes a pending Workspace A scheduler $name after Workspace B starts and completes an independent $action',
    async (scenario) => {
      const user = userEvent.setup();
      const pendingA = createDeferred<unknown>();
      const pendingB = createDeferred<unknown>();
      const aSettlement = createDeferred<{ items: unknown[] }>();
      let aReads = 0;
      let bReads = 0;
      const listSchedulerAdmissions = vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
          if (workspaceId === WORKSPACE_B.id) {
            bReads += 1;
            return Promise.resolve({ items: bReads === 1 ? scenario.bInitial : scenario.bSettled });
          }
          aReads += 1;
          if (aReads === 1) return Promise.resolve({ items: scenario.aInitial });
          return aSettlement.promise;
        });
      const retrySchedulerAdmission =
        scenario.mutate === 'retrySchedulerAdmission'
          ? vi
              .fn()
              .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
                workspaceId === WORKSPACE.id ? pendingA.promise : pendingB.promise
              )
          : vi.fn().mockResolvedValue(SCHEDULER_RETRY_MUTATION);
      const cancelSchedulerAdmission =
        scenario.mutate === 'cancelSchedulerAdmission'
          ? vi
              .fn()
              .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
                workspaceId === WORKSPACE.id ? pendingA.promise : pendingB.promise
              )
          : vi.fn().mockResolvedValue(SCHEDULER_CANCEL_MUTATION);
      const mutate =
        scenario.mutate === 'retrySchedulerAdmission'
          ? retrySchedulerAdmission
          : cancelSchedulerAdmission;
      const client = makeClient({
        'scheduler.list': listSchedulerAdmissions,
        'scheduler.retry': retrySchedulerAdmission,
        'scheduler.cancel': cancelSchedulerAdmission,
      });
      renderApp('/recovery', client);

      const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
      const workers = screen.getByRole('region', { name: 'Interrupted workers' });
      await user.click(
        within(rowFor(scheduler, scenario.aLabel)).getByRole('button', { name: scenario.action })
      );
      await waitFor(() => expect(mutate.mock.calls).toEqual([scenario.aArgs]));
      expectActionUnavailable(scheduler, 'Retry');
      expectActionUnavailable(scheduler, 'Cancel');

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      await waitFor(() =>
        expect(within(scheduler).getByText('agent_ops', { exact: true })).toBeInTheDocument()
      );
      const bButton = within(scheduler).getByRole('button', { name: scenario.action });
      expect(bButton).toBeEnabled();
      await user.click(bButton);
      await waitFor(() => expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]));

      await act(async () => {
        pendingB.resolve(
          scenario.mutate === 'retrySchedulerAdmission'
            ? SCHEDULER_RETRY_MUTATION
            : SCHEDULER_CANCEL_MUTATION
        );
        await pendingB.promise;
      });
      await waitFor(() =>
        expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length).toBe(2)
      );
      expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id)).toEqual([
        [{ workspaceId: WORKSPACE.id }],
      ]);
      expect(within(scheduler).queryByRole('alert')).toBeNull();
      if (scenario.bSettled.length === 0) {
        expect(within(scheduler).getByText('No scheduler admissions')).toBeInTheDocument();
      } else {
        expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument();
        expect(within(scheduler).queryByText('Denied', { exact: true })).toBeNull();
        expect(within(scheduler).queryByRole('button', { name: 'Retry' })).toBeNull();
        expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
      }
      expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);
      expect(workerActionButton(workers)).toBeEnabled();

      if (scenario.mode === 'success') {
        await act(async () => {
          pendingA.resolve(
            scenario.mutate === 'retrySchedulerAdmission'
              ? SCHEDULER_RETRY_MUTATION
              : SCHEDULER_CANCEL_MUTATION
          );
          await pendingA.promise;
        });
        await waitFor(() =>
          expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id).length).toBe(2)
        );
        expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id)).toEqual([
          [{ workspaceId: WORKSPACE.id }],
          [{ workspaceId: WORKSPACE.id }],
        ]);
        expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length).toBe(2);
        expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);
        expect(within(scheduler).queryByRole('alert')).toBeNull();
        if (scenario.bSettled.length === 0) {
          expect(within(scheduler).getByText('No scheduler admissions')).toBeInTheDocument();
        } else {
          expect(within(scheduler).getByText('Queued', { exact: true })).toBeInTheDocument();
          expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
        }

        act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
        await waitFor(() =>
          expect(within(scheduler).getByText(scenario.aLabel, { exact: true })).toBeInTheDocument()
        );
        expectActionUnavailable(scheduler, 'Retry');
        expectActionUnavailable(scheduler, 'Cancel');

        await act(async () => {
          aSettlement.resolve({ items: scenario.aSettled });
          await aSettlement.promise;
        });
        await waitFor(() => {
          expect(within(scheduler).queryByText(scenario.originGone, { exact: true })).toBeNull();
          expect(within(scheduler).queryByRole('alert')).toBeNull();
          const cancelButtons = within(scheduler).getAllByRole('button', { name: 'Cancel' });
          expect(cancelButtons).toHaveLength(scenario.aSettled.length);
          expect(cancelButtons.every((button) => !button.hasAttribute('disabled'))).toBe(true);
        });
        expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);
        expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length).toBe(2);
        expect(workerActionButton(workers)).toBeEnabled();
        poisonDom();
        return;
      }

      await act(async () => {
        pendingA.reject(
          new ApiCallError(400, 'scheduler-private failure', { code: scenario.errorCode })
        );
        await pendingA.promise.catch(() => undefined);
      });
      expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id)).toEqual([
        [{ workspaceId: WORKSPACE.id }],
      ]);
      expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length).toBe(2);
      expect(within(scheduler).queryByRole('alert')).toBeNull();
      expect(screen.queryByText('scheduler-private failure')).not.toBeInTheDocument();
      if (scenario.bSettled.length === 0) {
        expect(within(scheduler).getByText('No scheduler admissions')).toBeInTheDocument();
      } else {
        expect(within(scheduler).getByRole('button', { name: 'Cancel' })).toBeEnabled();
      }
      expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
      await waitFor(() =>
        expect(within(scheduler).getByText(scenario.aLabel, { exact: true })).toBeInTheDocument()
      );
      const returnedAlert = await within(scheduler).findByRole('alert');
      expect(returnedAlert).toHaveTextContent(scenario.errorMessage);
      expect(returnedAlert).not.toHaveTextContent('scheduler-private failure');
      expectActionUnavailable(scheduler, 'Retry');
      expectActionUnavailable(scheduler, 'Cancel');
      const staleRetry = within(scheduler).queryByRole('button', { name: 'Retry' });
      if (staleRetry) await user.click(staleRetry);
      for (const staleCancel of within(scheduler).queryAllByRole('button', { name: 'Cancel' })) {
        await user.click(staleCancel);
      }
      expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);

      const aReadsBeforeRetry = schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id).length;
      const bReadsBeforeRetry = schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length;
      await user.click(within(returnedAlert).getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE.id).length).toBe(
          aReadsBeforeRetry + 1
        )
      );
      expect(schedulerReadsFor(listSchedulerAdmissions, WORKSPACE_B.id).length).toBe(
        bReadsBeforeRetry
      );
      expect(mutate.mock.calls).toEqual([scenario.aArgs, scenario.bArgs]);
      expectActionUnavailable(scheduler, 'Retry');
      expectActionUnavailable(scheduler, 'Cancel');
      expect(workerActionButton(workers)).toBeEnabled();
      poisonDom();
    }
  );

  it.each([
    {
      name: 'Workspace search result',
      items: [SEARCH_WORKSPACE],
      title: SEARCH_WORKSPACE.title,
      destination: '/needs-you',
    },
    {
      name: 'cross-Workspace thread result',
      items: [SEARCH_CROSS_WORKSPACE],
      title: SEARCH_CROSS_WORKSPACE.title,
      destination: `/w/${WORKSPACE_B.id}/t/${SEARCH_CROSS_WORKSPACE.id}`,
    },
  ])(
    'does not navigate or read a $name under the wrong Workspace while authorized discovery is pending',
    async (scenario) => {
      const user = userEvent.setup();
      const discovery = createDeferred<{
        items: Array<{ workspace: { id: string; name: string } }>;
      }>();
      const events: string[] = [];
      const unsubscribe = useWorkspaceStore.subscribe((state) => {
        if (state.currentWorkspaceId === WORKSPACE_B.id) events.push('workspace');
      });
      let pathname = '';
      const getThread = vi.fn().mockResolvedValue({
        id: SEARCH_CROSS_WORKSPACE.id,
        workspaceId: WORKSPACE_B.id,
        name: SEARCH_CROSS_WORKSPACE.title,
        preview: SEARCH_CROSS_WORKSPACE.title,
        status: 'active',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      });
      const listThreadItems = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
      const getThreadDashboard = vi.fn().mockResolvedValue({ turns: [] });
      const getWorkspaceDashboard = vi.fn().mockResolvedValue({ activeWork: [] });
      // The dashboard method still takes a scalar Workspace id; this counterexample checks the oracle.
      await getWorkspaceDashboard(WORKSPACE.id);
      expect(
        getWorkspaceDashboard.mock.calls.filter(([workspaceId]) => workspaceId === WORKSPACE.id)
      ).toHaveLength(1);
      getWorkspaceDashboard.mockClear();
      const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
      const client = makeClient(
        {
          'app.search': vi.fn().mockResolvedValue({ items: scenario.items }),
          'thread.dashboard': getThreadDashboard,
          'workspace.dashboard': getWorkspaceDashboard,
          'conversation.navigation': listConversationNavigation,
        },
        {
          'workspace.list': vi.fn().mockReturnValue(discovery.promise),
          'thread.read': getThread,
          'thread.items': listThreadItems,
        }
      );
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id });
      renderApp('/new', client, (next) => {
        pathname = next;
        if (next === scenario.destination) events.push('navigate');
      });

      expect(await screen.findByRole('status')).toHaveTextContent('Checking account access…');
      expect(
        screen.queryByRole('heading', { level: 1, name: 'What can we get done?' })
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: scenario.title })).not.toBeInTheDocument();
      expect(pathname).toBe('/new');
      expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE.id);
      expect([
        getWorkspaceDashboard.mock.calls.length,
        getThread.mock.calls.length,
        getThreadDashboard.mock.calls.length,
        listThreadItems.mock.calls.length,
        listConversationNavigation.mock.calls.length,
      ]).toEqual([0, 0, 0, 0, 0]);
      expect(events).toEqual([]);

      await act(async () => {
        discovery.resolve({
          items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
            workspace,
            isOwner: true,
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        });
        await discovery.promise;
      });
      expect(
        await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(listConversationNavigation).toHaveBeenCalledWith({
          workspaceId: WORKSPACE.id,
          limit: 50,
        })
      );
      await submitSearch(user);
      // The sidebar group shows the Workspace name too, so wait for the Search result row.
      expect(await screen.findByRole('menuitem', { name: scenario.title })).toBeInTheDocument();
      expect(pathname).toBe('/new');
      const workspaceAReadsBeforeDestination = [
        getWorkspaceDashboard.mock.calls.filter(([input]) => input.workspaceId === WORKSPACE.id)
          .length,
        getThread.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id).length,
        getThreadDashboard.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id)
          .length,
        listThreadItems.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id)
          .length,
        listConversationNavigation.mock.calls.filter(
          ([{ workspaceId }]) => workspaceId === WORKSPACE.id
        ).length,
      ];

      if (pathname !== scenario.destination) {
        await user.click(screen.getByRole('menuitem', { name: scenario.title }));
      }
      await waitFor(() => expect(pathname).toBe(scenario.destination));
      expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE_B.id);
      expect(events).toEqual(['workspace', 'navigate']);
      expect([
        getWorkspaceDashboard.mock.calls.filter(([input]) => input.workspaceId === WORKSPACE.id)
          .length,
        getThread.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id).length,
        getThreadDashboard.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id)
          .length,
        listThreadItems.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE.id)
          .length,
        listConversationNavigation.mock.calls.filter(
          ([{ workspaceId }]) => workspaceId === WORKSPACE.id
        ).length,
      ]).toEqual(
        scenario.destination === '/needs-you'
          ? workspaceAReadsBeforeDestination.map((count, index) =>
              index === 0 || index === 4 ? count + 1 : count
            )
          : workspaceAReadsBeforeDestination
      );
      if (scenario.destination === '/' || scenario.destination === '/needs-you') {
        await waitFor(() =>
          expect(listConversationNavigation).toHaveBeenCalledWith({
            workspaceId: WORKSPACE_B.id,
            limit: 50,
          })
        );
      } else {
        await waitFor(() =>
          expect(getThread).toHaveBeenCalledWith({
            workspaceId: WORKSPACE_B.id,
            threadId: SEARCH_CROSS_WORKSPACE.id,
          })
        );
        expect(
          getThread.mock.calls.filter(([argument]) => argument.workspaceId === WORKSPACE_B.id)
        ).toHaveLength(1);
        expect(getThreadDashboard).not.toHaveBeenCalledWith(
          expect.objectContaining({ workspaceId: WORKSPACE.id })
        );
      }
      unsubscribe();
      poisonDom();
    }
  );

  it.each([
    {
      name: 'thread hit with workspaceId while authorized Workspace discovery is pending',
      admitted: null,
      hit: SEARCH_CROSS_WORKSPACE,
    },
    {
      name: 'workspace hit whose target is its id while authorized Workspace discovery is pending',
      admitted: null,
      hit: SEARCH_WORKSPACE,
    },
    {
      name: 'thread hit with workspaceId for an unadmitted Workspace target',
      admitted: [WORKSPACE],
      hit: SEARCH_CROSS_WORKSPACE,
    },
    {
      name: 'workspace hit whose target is its id for an unadmitted Workspace target',
      admitted: [WORKSPACE],
      hit: SEARCH_WORKSPACE,
    },
  ])('disables Search palette hits for a $name', async (scenario) => {
    const user = userEvent.setup();
    const discovery = createDeferred<{
      items: Array<{ workspace: { id: string; name: string } }>;
    }>();
    const client = makeClient(
      { 'app.search': vi.fn().mockResolvedValue({ items: [scenario.hit] }) },
      { 'workspace.list': vi.fn().mockReturnValue(discovery.promise) }
    );
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id });
    renderApp('/new', client);

    expect(scenario.hit.kind === 'workspace' ? scenario.hit.id : scenario.hit.workspaceId).toBe(
      WORKSPACE_B.id
    );
    if (scenario.hit.kind === 'workspace') {
      expect(scenario.hit.workspaceId).toBeUndefined();
    } else {
      expect(scenario.hit.workspaceId).toBe(WORKSPACE_B.id);
    }
    if (scenario.admitted) {
      await act(async () => {
        discovery.resolve({
          items: scenario.admitted.map((workspace) => ({
            workspace,
            isOwner: true,
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        });
        await discovery.promise;
      });
      expect(
        await screen.findByRole('heading', { level: 1, name: 'What can we get done?' })
      ).toBeInTheDocument();
      await submitSearch(user);
      expect(await screen.findByRole('menuitem', { name: scenario.hit.title })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
    } else {
      expect(await screen.findByRole('status')).toHaveTextContent('Checking account access…');
      expect(
        screen.queryByRole('heading', { level: 1, name: 'What can we get done?' })
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: scenario.hit.title })).not.toBeInTheDocument();
    }
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE.id);
    poisonDom();
  });
});
