import {
  ImportWorkspaceArtifactRequestSchema,
  ImportWorkspaceArtifactResponseSchema,
  IntroduceWorkspaceArtifactRequestSchema,
  IntroduceWorkspaceArtifactResponseSchema,
} from '@openkit/app-api-schemas';
import type { ApiCallError, CoreClient } from '@openkit/core-client';
import {
  ArtifactSchema,
  ItemSchema,
  ListArtifactsResponseSchema,
  ListThreadsResponseSchema,
  ThreadSchema,
  TurnReadProjectionSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { checkForms, renderForm, textField } from '../../test/form-check';
import { coreFailure } from '../../test/operation-failure';
import { lookAgain, repeatChange, repeatLabel, unknownOutcome } from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import { isAuthoritativeIntroduceItem } from './data';

const TIMESTAMP = '2026-08-29T02:00:00.000Z';
const POISON_SECRET = 'sk-FAKE_f236';
const PREVIEW_BODY = 'Weekly competitor summary for the research workspace.';
const PREVIEW_DIGEST = 'sha256:47b8ddf66206442a533377531bd1a877f9bf910a0d62b205e9bfd86b4b7e1707';
const IMPORT_TITLE = 'Imported weekly summary';
const IMPORT_CONTENT = '# Imported weekly summary';
const IMPORT_DIGEST = 'sha256:c61601b9584981695f0ace9e91299e34b15911bc934642519ed95d076df3360e';
const IMPORT_TITLE_V2 = 'Imported weekly summary revised';
const IMPORT_CONTENT_V2 = '# Imported weekly summary\n\nRevised edition.';
const IMPORT_SUMMARY_V2 = 'Revised imported weekly summary.';
const IMPORT_DIGEST_V2 = 'sha256:a4aa759b692e6f4441b35376f10c0faa5ee948bf7ab011b1732c6dffb52fac4e';
const SECONDARY_IMPORT_TITLE = 'Imported competitor appendix';
const SECONDARY_IMPORT_CONTENT = '# Imported competitor appendix';
const SECONDARY_IMPORT_DIGEST =
  'sha256:8ecbbc69fee9cfe754926024b3e86dd3b42be5c88161db5bde71256c4d73eda4';
const OPS_BODY = 'Ops body';
const OPS_DIGEST = 'sha256:b8238e0ad296bb47e6fa9c2ec1ef244c58bc91b5046e2bc56d2ca1bcf1b6843f';
const INTRODUCE_TURN_ID = 'tu_00000000-0000-7ac2-a032-335d20c2771a';
const INTRODUCE_ITEM_ID = 'it_00000000-0000-7f18-82b3-fd8ca1594ced';
const DISTRACTOR_TITLE = 'Mismatched distractor artifact';
const DISTRACTOR_SUMMARY = 'Distractor summary must not settle introduction';
const MULTILINE_MARKDOWN = '# Imported weekly summary\n\nSecond paragraph with **emphasis**.';
const MULTILINE_MARKDOWN_DIGEST =
  'sha256:1d6ffbe6dd46a907b2a3fe1b404e0a7c575783ea61e7a9dbc25f3efbda678c13';
const MULTILINE_PLAIN = 'Line one\nLine two\nLine three';
const MULTILINE_PLAIN_DIGEST =
  'sha256:46c949c0b79bc3c1eef1d2970222427b7a0e8d70233d4cc2429535f0f41a0e9a';
const MULTILINE_JSON = '{\n  "title": "weekly",\n  "ready": true\n}';
const MULTILINE_JSON_DIGEST =
  'sha256:8d2a142ab0a8c7d7a220b2ad401f49f4e1e2060483dbf425048336b538b38fda';
const MULTILINE_MARKDOWN_IMPORT = {
  requestId: 'req_multiline_markdown',
  title: 'Multiline import',
  mediaType: 'text/markdown',
  content: MULTILINE_MARKDOWN,
  contentDigest: MULTILINE_MARKDOWN_DIGEST,
} as const;
const MULTILINE_PLAIN_IMPORT = {
  requestId: 'req_multiline_plain',
  title: 'Multiline import',
  mediaType: 'text/plain',
  content: MULTILINE_PLAIN,
  contentDigest: MULTILINE_PLAIN_DIGEST,
} as const;
const MULTILINE_JSON_IMPORT = {
  requestId: 'req_multiline_json',
  title: 'Multiline import',
  mediaType: 'application/json',
  content: MULTILINE_JSON,
  contentDigest: MULTILINE_JSON_DIGEST,
} as const;

function workspaceRecord(
  id: string,
  name: string,
  kind: 'research' | 'operations',
  counts: { threadCount: number; artifactCount: number }
) {
  return WorkspaceRecordSchema.parse({
    id,
    name,
    kind,
    status: 'active',
    counts: { ...counts, knowledgeEntryCount: 0 },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  });
}

const WORKSPACE = workspaceRecord(
  'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  'Market research',
  'research',
  {
    threadCount: 1,
    artifactCount: 2,
  }
);
const WORKSPACE_B = workspaceRecord(
  'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
  'Ops workspace',
  'operations',
  {
    threadCount: 1,
    artifactCount: 1,
  }
);

const THREAD_NAME = 'Competitive teardown';
const THREAD = ThreadSchema.parse({
  visibility: 'workspace',
  entryPath: 'conversation',
  id: 'th_00000000-0000-7795-b51b-fdaf75668bc1',
  owner: { kind: 'workspace', workspaceId: WORKSPACE.id },
  name: THREAD_NAME,
  preview: THREAD_NAME,
  status: 'active',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});
const THREAD_B = ThreadSchema.parse({
  ...THREAD,
  id: 'th_00000000-0000-7c50-b3e8-778872f15252',
  owner: { kind: 'workspace', workspaceId: WORKSPACE_B.id },
  name: 'Ops thread',
  preview: 'Ops thread',
});

const ARTIFACT = ArtifactSchema.parse({
  id: 'ar_00000000-0000-70ff-a91b-5bec57f685d9',
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-728d-b485-eaf3b3d62ded',
  turnId: 'tu_00000000-0000-7995-899e-1efea8c86c29',
  kind: 'report',
  title: 'Weekly competitor summary',
  status: 'ready',
  summary: 'One-page research summary.',
  version: 1,
  content: { format: 'markdown', body: PREVIEW_BODY },
  contentDigest: PREVIEW_DIGEST,
  lastMutationRequestId: POISON_SECRET,
  origin: {
    kind: 'turn-output',
    threadId: 'th_00000000-0000-728d-b485-eaf3b3d62ded',
    turnId: 'tu_00000000-0000-7995-899e-1efea8c86c29',
    requestId: POISON_SECRET,
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const IMPORTED_ARTIFACT = ArtifactSchema.parse({
  ...ARTIFACT,
  id: 'ar_00000000-0000-7a0a-bfc8-c90c11d8be01',
  kind: 'file',
  threadId: null,
  turnId: null,
  title: IMPORT_TITLE,
  summary: null,
  content: { format: 'markdown', body: IMPORT_CONTENT },
  contentDigest: IMPORT_DIGEST,
  lastMutationRequestId: 'req_imported',
  origin: {
    kind: 'imported',
    sourceKind: 'direct-import',
    sourceId: 'req_imported',
    sourceDigest: IMPORT_DIGEST,
    actor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
    requestId: 'req_imported',
    recordedAt: TIMESTAMP,
  },
});

const IMPORTED_ARTIFACT_V2 = ArtifactSchema.parse({
  ...IMPORTED_ARTIFACT,
  version: 2,
  title: IMPORT_TITLE_V2,
  summary: IMPORT_SUMMARY_V2,
  content: { format: 'markdown', body: IMPORT_CONTENT_V2 },
  contentDigest: IMPORT_DIGEST_V2,
  lastMutationRequestId: 'req_imported_v2',
});

const SECONDARY_IMPORTED_ARTIFACT = ArtifactSchema.parse({
  ...IMPORTED_ARTIFACT,
  id: 'ar_00000000-0000-7290-bd57-0c3546b1bebb',
  title: SECONDARY_IMPORT_TITLE,
  content: { format: 'markdown', body: SECONDARY_IMPORT_CONTENT },
  contentDigest: SECONDARY_IMPORT_DIGEST,
  lastMutationRequestId: 'req_imported_appendix',
  origin: {
    ...IMPORTED_ARTIFACT.origin,
    sourceId: 'req_imported_appendix',
    sourceDigest: SECONDARY_IMPORT_DIGEST,
    requestId: 'req_imported_appendix',
  },
});

const ARTIFACT_B = ArtifactSchema.parse({
  ...ARTIFACT,
  id: 'ar_00000000-0000-7b5a-81a1-cdfdbbbe8ee4',
  workspaceId: WORKSPACE_B.id,
  threadId: 'th_00000000-0000-7257-9b2f-ee6cf74339f8',
  turnId: 'tu_00000000-0000-7705-8a5a-4092f915dc5e',
  title: 'Ops runbook',
  summary: 'Ops-only artifact.',
  content: { format: 'markdown', body: OPS_BODY },
  contentDigest: OPS_DIGEST,
  lastMutationRequestId: 'req_ops',
  origin: {
    kind: 'turn-output',
    threadId: 'th_00000000-0000-7257-9b2f-ee6cf74339f8',
    turnId: 'tu_00000000-0000-7705-8a5a-4092f915dc5e',
    requestId: 'req_ops',
  },
});

const IMPORT_MUTATION = ImportWorkspaceArtifactResponseSchema.parse({
  artifactId: 'ar_00000000-0000-70ea-afe3-80659d404bf3',
  artifactVersion: 1,
});
const INTRODUCE_MUTATION = IntroduceWorkspaceArtifactResponseSchema.parse({
  artifactId: IMPORTED_ARTIFACT.id,
  artifactVersion: IMPORTED_ARTIFACT.version,
  turnId: INTRODUCE_TURN_ID,
  itemId: INTRODUCE_ITEM_ID,
});
const INTRODUCE_MUTATION_V2 = IntroduceWorkspaceArtifactResponseSchema.parse({
  ...INTRODUCE_MUTATION,
  artifactVersion: IMPORTED_ARTIFACT_V2.version,
});

type MethodOverrides = Partial<Record<string, unknown>>;

function artifactsFor(workspaceId: string) {
  return workspaceId === WORKSPACE_B.id ? [ARTIFACT_B] : [ARTIFACT, IMPORTED_ARTIFACT];
}

function threadsFor(workspaceId: string) {
  return workspaceId === WORKSPACE_B.id ? [THREAD_B] : [THREAD];
}

/** Build one completed artifact-reference Item for an introduction Turn. */
function introduceItem(input: {
  id: string;
  artifactId: string;
  artifactVersion: number;
  lastMutationRequestId: string;
  title: string;
  summary: string | null;
  workspaceId?: string;
  threadId?: string;
  turnId?: string;
  status?: 'completed' | 'in_progress' | 'failed' | 'declined';
}) {
  const item = ItemSchema.parse({
    id: input.id,
    owner: { kind: 'workspace', workspaceId: input.workspaceId ?? WORKSPACE.id },
    threadId: input.threadId ?? THREAD.id,
    turnId: input.turnId ?? INTRODUCE_TURN_ID,
    type: 'artifact-reference',
    status: input.status ?? 'completed',
    artifactId: input.artifactId,
    artifactVersion: input.artifactVersion,
    lastMutationRequestId: input.lastMutationRequestId,
    title: input.title,
    summary: input.summary,
    createdAt: TIMESTAMP,
    completedAt: TIMESTAMP,
  });
  if (item.type !== 'artifact-reference') {
    throw new Error(`expected artifact-reference, got ${item.type}`);
  }
  return item;
}

/** Schema-valid completed Item that is not an artifact-reference. */
function extraNonArtifactItem() {
  return ItemSchema.parse({
    id: 'it_00000000-0000-7e24-8e25-a1905413624b',
    owner: { kind: 'workspace', workspaceId: WORKSPACE.id },
    threadId: THREAD.id,
    turnId: INTRODUCE_TURN_ID,
    type: 'status',
    status: 'completed',
    level: 'info',
    title: DISTRACTOR_TITLE,
    summary: DISTRACTOR_SUMMARY,
    createdAt: TIMESTAMP,
    completedAt: TIMESTAMP,
  });
}

/** Build an introduction Turn around one artifact-reference Item, with optional contradictory fields. */
function introduceTurn(
  item: ReturnType<typeof introduceItem>,
  extras: {
    extraItems?: Array<ReturnType<typeof ItemSchema.parse>>;
    id?: string;
    status?: 'cancelled' | 'completed' | 'failed' | 'interrupted' | 'pending' | 'running';
    threadId?: string;
    workspaceId?: string;
  } = {}
) {
  const status = extras.status ?? 'completed';
  const completed = status === 'completed';
  return TurnReadProjectionSchema.parse({
    id: extras.id ?? INTRODUCE_TURN_ID,
    owner: { kind: 'workspace', workspaceId: extras.workspaceId ?? WORKSPACE.id },
    threadId: extras.threadId ?? THREAD.id,
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
    items: extras.extraItems ? [item, ...extras.extraItems] : [item],
    error: null,
    configVersion: null,
    startedAt: TIMESTAMP,
    completedAt: completed ? TIMESTAMP : null,
    durationMs: completed ? 0 : null,
    status,
    contextPackageDigest: null,
  });
}

/** Matching completed artifact-reference Item for the frozen introduction receipt. */
function matchedIntroduceItem(requestId: string, workspaceId = WORKSPACE.id) {
  return introduceItem({
    id: INTRODUCE_MUTATION.itemId,
    artifactId: INTRODUCE_MUTATION.artifactId,
    artifactVersion: INTRODUCE_MUTATION.artifactVersion,
    lastMutationRequestId: requestId,
    title: IMPORTED_ARTIFACT.title,
    summary: IMPORTED_ARTIFACT.summary,
    workspaceId,
  });
}

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(
  overrides: { operations?: MethodOverrides; core?: MethodOverrides; app?: MethodOverrides } = {}
): CoreClient {
  const artifacts = [...artifactsFor(WORKSPACE.id), ...artifactsFor(WORKSPACE_B.id)];
  const exactDetails = new Map<string, ReturnType<typeof ArtifactSchema.parse>>();
  const client = {
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...overrides.core,
    },
    app: { ...overrides.app },
    // These tests override the import command; its current binding carries metadata and a Blob.
    artifactFiles: {
      import:
        overrides.operations?.['artifact.import'] ?? vi.fn().mockResolvedValue(IMPORT_MUTATION),
      browserDownloadUrl: ({
        artifactId,
        artifactVersion,
      }: {
        artifactId: string;
        artifactVersion: number;
      }) => `/download/${artifactId}/${artifactVersion}`,
    },
    operations: {
      'thread.list': vi
        .fn()
        .mockImplementation((workspaceId: string) =>
          Promise.resolve(ListThreadsResponseSchema.parse({ items: threadsFor(workspaceId) }))
        ),
      'artifact.list': vi
        .fn()
        .mockImplementation(
          ({ workspaceId }: Parameters<CoreClient['operations']['artifact.list']>[0]) =>
            Promise.resolve(ListArtifactsResponseSchema.parse({ items: artifactsFor(workspaceId) }))
        ),
      'artifact.read': vi
        .fn()
        .mockImplementation(
          ({
            workspaceId,
            artifactId,
          }: Parameters<CoreClient['operations']['artifact.read']>[0]) => {
            const record = artifacts.find(
              (item) => item.workspaceId === workspaceId && item.id === artifactId
            );
            return record
              ? Promise.resolve(record)
              : Promise.reject(new Error(`Artifact not found: ${artifactId}`));
          }
        ),
      'artifact.version-list': vi
        .fn()
        .mockImplementation(({ artifactId }: { artifactId: string }) => {
          const artifact = exactDetails.get(artifactId);
          return Promise.resolve({
            items: artifact
              ? [
                  {
                    workspaceId: artifact.workspaceId,
                    artifactId: artifact.id,
                    artifactVersion: artifact.version,
                    parentVersion: artifact.version === 1 ? null : artifact.version - 1,
                    title: artifact.title,
                    summary: artifact.summary,
                    contentDigest: artifact.contentDigest,
                    actor:
                      artifact.origin.kind === 'imported'
                        ? artifact.origin.actor
                        : { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
                    threadId: artifact.threadId,
                    turnId: artifact.turnId,
                    requestId: artifact.lastMutationRequestId,
                    recordedAt: artifact.updatedAt,
                  },
                ]
              : [],
          });
        }),
      'artifact.introduce': vi.fn().mockResolvedValue(INTRODUCE_MUTATION),
      'turn.read': vi.fn(),
      ...overrides.operations,
      'workspace.list':
        overrides.operations?.['workspace.list'] ??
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
  const readArtifact = client.operations['artifact.read'];
  return {
    ...client,
    operations: {
      ...client.operations,
      'artifact.read': vi.fn().mockImplementation(async (input) => {
        const artifact = await readArtifact(input);
        exactDetails.set(artifact.id, artifact);
        return artifact;
      }),
    },
  };
}

function renderApp(path: string, client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const mounted = renderForm(wrapper(<AppRoutes />));
  return { client, queryClient, unmount: mounted.unmount, mounted };
}

/** Selects one listed option from an accessible combobox or listbox trigger. */
async function selectListedOption(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  option: string
) {
  const trigger =
    screen
      .queryAllByRole('button', { name: new RegExp(`^${name}$`, 'i') })
      .find((button) => button.getAttribute('aria-haspopup') === 'listbox') ??
    screen.getByRole('combobox', { name: new RegExp(`^${name}$`, 'i') });
  await user.click(trigger);
  await user.click(
    within(await screen.findByRole('listbox')).getByRole('option', { name: option })
  );
}

/** Fills the bounded Workspace Artifact import form and submits it. */
async function submitImport(
  user: ReturnType<typeof userEvent.setup>,
  input: { title: string; mediaType: string; content: string } = {
    title: IMPORT_TITLE,
    mediaType: 'text/markdown',
    content: IMPORT_CONTENT,
  }
) {
  await user.click(screen.getByRole('button', { name: /^import$/i }));
  await user.type(screen.getByRole('textbox', { name: 'Title' }), input.title);
  await user.type(screen.getByRole('textbox', { name: 'Content' }), input.content);
  expect(screen.getByText(input.mediaType)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /^import$/i }));
}

/** Opens one listed Artifact by its product title. */
async function openArtifact(user: ReturnType<typeof userEvent.setup>, title: string) {
  await user.click(await screen.findByRole('button', { name: new RegExp(title) }));
}

/** Opens the imported Artifact and chooses one existing Workspace Thread. */
async function chooseIntroduceThread(
  user: ReturnType<typeof userEvent.setup>,
  threadName = THREAD_NAME
) {
  await openArtifact(user, IMPORTED_ARTIFACT.title);
  await selectListedOption(user, 'Conversation', threadName);
}

/** Fills Import Content through the accessible multiline control and submits. */
async function submitMultilineImport(
  user: ReturnType<typeof userEvent.setup>,
  input: { title: string; mediaType: string; content: string }
) {
  await user.click(screen.getByRole('button', { name: /^import$/i }));
  await user.type(screen.getByRole('textbox', { name: 'Title' }), input.title);
  const content = screen.getByRole('textbox', { name: 'Content' });
  expect(content.tagName).toBe('TEXTAREA');
  expect(content).toHaveAccessibleName('Content');
  await user.click(content);
  await user.paste(input.content);
  expect(content).toHaveValue(input.content);
  expect(screen.getByText(input.mediaType)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /^import$/i }));
}

/** Starts one imported-Artifact introduction whose authoritative Turn is still pending. */
async function startImportedIntroduction(user: ReturnType<typeof userEvent.setup>) {
  const turnRead = deferred<ReturnType<typeof introduceTurn>>();
  const getTurn = vi.fn().mockReturnValue(turnRead.promise);
  const introduceWorkspaceArtifact = vi.fn().mockResolvedValue(INTRODUCE_MUTATION);
  renderApp(
    '/artifacts',
    makeClient({
      operations: {
        'artifact.list': vi
          .fn()
          .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] })),
        'artifact.introduce': introduceWorkspaceArtifact,
        'turn.read': getTurn,
      },
    })
  );
  expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
  expect(IMPORTED_ARTIFACT.origin.kind).toBe('imported');
  expect(IMPORTED_ARTIFACT.threadId).toBeNull();
  expect(IMPORTED_ARTIFACT.turnId).toBeNull();
  await chooseIntroduceThread(user);
  expect(await screen.findByText(IMPORT_CONTENT)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /add to conversation/i }));
  await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1));
  const command = acceptedIntroduce(introduceWorkspaceArtifact);
  await waitFor(() =>
    expect(getTurn.mock.calls.map(([input]) => input)).toEqual([
      { workspaceId: WORKSPACE.id, threadId: THREAD.id, turnId: INTRODUCE_MUTATION.turnId },
    ])
  );
  return {
    command,
    'turn.read': getTurn,
    'artifact.introduce': introduceWorkspaceArtifact,
    turnRead,
  };
}

/** Fail-closed recovery UI after a contradictory introduction Turn, with no later mutation. */
async function assertFailClosedIntroductionRecovery(
  introduceWorkspaceArtifact: ReturnType<typeof vi.fn>,
  getTurn: ReturnType<typeof vi.fn>
) {
  expect(screen.queryByText(new RegExp(`added to ${THREAD_NAME}`, 'i'))).not.toBeInTheDocument();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent("Couldn't confirm the addition to the conversation.");
  expect(alert).not.toHaveTextContent('recovery_required');
  expect(alert).not.toHaveTextContent(/private failure/i);
  expect(screen.queryByText(DISTRACTOR_TITLE)).not.toBeInTheDocument();
  expect(screen.queryByText(DISTRACTOR_SUMMARY)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
  expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
  const firstRead = structuredClone(getTurn.mock.calls[0]![0]);
  await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(getTurn).toHaveBeenCalledTimes(2));
  expect(getTurn.mock.calls[1]![0]).toEqual(firstRead);
  expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1);
  assertNoLeakedInternals();
}

function acceptedImport(mock: ReturnType<typeof vi.fn>, index = 0) {
  const [{ workspaceId, ...input }] = mock.mock.calls[index] ?? [];
  expect(workspaceId).toBe(WORKSPACE.id);
  return ImportWorkspaceArtifactRequestSchema.parse(input);
}

function acceptedIntroduce(mock: ReturnType<typeof vi.fn>, index = 0) {
  const [{ workspaceId, threadId, artifactId, ...input }] = mock.mock.calls[index] ?? [];
  expect([workspaceId, threadId, artifactId]).toEqual([
    WORKSPACE.id,
    THREAD.id,
    IMPORTED_ARTIFACT.id,
  ]);
  return IntroduceWorkspaceArtifactRequestSchema.parse(input);
}

function assertNoLeakedInternals() {
  const serialized = document.documentElement.outerHTML;
  expect(serialized).not.toContain(POISON_SECRET);
  expect(serialized).not.toContain(DISTRACTOR_SUMMARY);
}

function privateError(status: number, code: string, privateText: string) {
  return coreFailure(status, code, privateText);
}

/** Starts one import or introduce command that fails with a typed public error. */
async function startTypedCommandFailure(
  user: ReturnType<typeof userEvent.setup>,
  command: 'import' | 'introduce',
  error: ApiCallError,
  retrySucceeds: boolean
) {
  const importWorkspaceArtifact = retrySucceeds
    ? vi.fn().mockRejectedValueOnce(error).mockResolvedValue(IMPORT_MUTATION)
    : vi.fn().mockRejectedValue(error);
  const introduceWorkspaceArtifact = retrySucceeds
    ? vi.fn().mockRejectedValueOnce(error).mockResolvedValue(INTRODUCE_MUTATION)
    : vi.fn().mockRejectedValue(error);
  const listArtifacts = vi
    .fn()
    .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] }));
  const getArtifact = vi.fn().mockResolvedValue(IMPORTED_ARTIFACT);
  renderApp(
    '/artifacts',
    makeClient({
      operations: {
        'artifact.list': listArtifacts,
        'artifact.read': getArtifact,
        'artifact.import': importWorkspaceArtifact,
        'artifact.introduce': introduceWorkspaceArtifact,
      },
    })
  );

  expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
  if (command === 'import') {
    await submitImport(user);
  } else {
    await chooseIntroduceThread(user);
    expect(await screen.findByText(IMPORT_CONTENT)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));
  }

  const mutation = command === 'import' ? importWorkspaceArtifact : introduceWorkspaceArtifact;
  await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
  const first =
    command === 'import'
      ? acceptedImport(importWorkspaceArtifact)
      : acceptedIntroduce(introduceWorkspaceArtifact);
  return {
    first,
    'artifact.read': getArtifact,
    'artifact.import': importWorkspaceArtifact,
    'artifact.introduce': introduceWorkspaceArtifact,
    'artifact.list': listArtifacts,
    mutation,
  };
}

async function disconnectWrites(queryClient: QueryClient, meta: ReturnType<typeof vi.fn>) {
  meta.mockRejectedValue(new Error('down'));
  await queryClient.invalidateQueries({ queryKey: ['core', 'meta'] });
}

beforeEach(() => {
  // jsdom's Blob lacks the browser byte-read method; FileReader supplies actual fixture bytes.
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value: function (this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
  });
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('Artifacts', () => {
  it('lists selected-Workspace artifacts, opens one exact artifact, and previews product-safe content', async () => {
    const user = userEvent.setup();
    const { client } = renderApp('/first-run', makeClient());
    const nav = within(
      await screen.findByRole('navigation', { name: 'Primary workspace navigation' })
    );
    await user.click(nav.getByRole('button', { name: 'Artifacts' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Artifacts' })).toBeVisible();
    expect(nav.getByRole('button', { name: 'Artifacts' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByText(/not yet backed by the kernel/i)).not.toBeInTheDocument();
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    expect(screen.getByText('Report · v1')).toBeInTheDocument();
    expect(screen.getByText('File · v1')).toBeInTheDocument();
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();
    assertNoLeakedInternals();
    expect(vi.mocked(client.operations['artifact.list']).mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id }],
    ]);
    expect(client.operations['artifact.read']).not.toHaveBeenCalled();

    await openArtifact(user, ARTIFACT.title);

    await waitFor(() =>
      expect(vi.mocked(client.operations['artifact.read']).mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, artifactId: ARTIFACT.id }],
      ])
    );
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    assertNoLeakedInternals();
  });

  it('opens the exact Artifact from a reloadable inventory URL and ignores other listed rows', async () => {
    const { client } = renderApp(
      `/artifacts?workspaceId=${WORKSPACE.id}&artifact=${ARTIFACT.id}`,
      makeClient()
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Artifacts' })).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(client.operations['artifact.read']).mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, artifactId: ARTIFACT.id }],
      ])
    );
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    expect(screen.queryByText(IMPORT_CONTENT)).not.toBeInTheDocument();
    expect(screen.queryByText(OPS_BODY)).not.toBeInTheDocument();
    assertNoLeakedInternals();
  });

  it.each([
    {
      name: 'a missing Artifact identity',
      path: `/artifacts?workspaceId=${WORKSPACE.id}&artifact=ar_00000000-0000-7515-9a4d-9d89c8135600`,
      expectCatalog: true,
    },
    {
      name: 'an Artifact identity from another Workspace',
      path: `/artifacts?workspaceId=${WORKSPACE.id}&artifact=${ARTIFACT_B.id}`,
      expectCatalog: true,
    },
    {
      name: 'an unknown Workspace identity',
      path: `/artifacts?workspaceId=ws_00000000-0000-7744-93d6-d2f551c62efa&artifact=${ARTIFACT.id}`,
      expectCatalog: false,
    },
  ])('does not open an unrelated Artifact for $name', async ({ path, expectCatalog }) => {
    const { client } = renderApp(path, makeClient());

    if (expectCatalog) {
      expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
      expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
      expect(screen.getByText("That artifact isn't available")).toBeInTheDocument();
    } else {
      expect(await screen.findByText("That workspace isn't available")).toBeInTheDocument();
      expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();
      expect(screen.queryByText(IMPORTED_ARTIFACT.title)).not.toBeInTheDocument();
    }
    expect(client.operations['artifact.read']).not.toHaveBeenCalled();
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_CONTENT)).not.toBeInTheDocument();
    expect(screen.queryByText(OPS_BODY)).not.toBeInTheDocument();
    assertNoLeakedInternals();
  });

  it.each([
    {
      name: 'shows a loading skeleton while the Artifact list is pending',
      list: () => new Promise(() => {}),
      expectLoading: true,
    },
    {
      name: 'shows an empty state when the selected Workspace has no Artifacts',
      list: () => Promise.resolve(ListArtifactsResponseSchema.parse({ items: [] })),
      expectLoading: false,
    },
  ])('$name', async ({ list, expectLoading }) => {
    renderApp(
      '/artifacts',
      makeClient({ core: {}, operations: { 'artifact.list': vi.fn().mockImplementation(list) } })
    );
    if (expectLoading) {
      await waitFor(() => expect(screen.getAllByLabelText('Loading').length).toBeGreaterThan(0));
      return;
    }
    expect(await screen.findByText(/no artifacts yet/i)).toBeInTheDocument();
    expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();
  });

  it('keeps the Artifact list visible and marks it stale while disconnected', async () => {
    renderApp(
      '/artifacts',
      makeClient({ core: { meta: vi.fn().mockRejectedValue(new Error('down')) } })
    );
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    expect(await screen.findByText('Status may be stale', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^import$/i })).toBeDisabled();
    assertNoLeakedInternals();
  });

  it.each([
    {
      name: 'denied',
      message: /access denied/i,
    },
    {
      name: 'failed',
      message: /couldn't load artifacts/i,
    },
  ])('recovers a $name Artifact list without leaking private text', async ({ name, message }) => {
    const error =
      name === 'denied'
        ? await privateError(403, 'workspace_access_denied', 'list-denied-private failure')
        : new Error('list-private failure');
    const user = userEvent.setup();
    const listArtifacts = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }));
    renderApp(
      '/artifacts',
      makeClient({ core: {}, operations: { 'artifact.list': listArtifacts } })
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/private failure/i);
    expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    expect(listArtifacts.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id }],
      [{ workspaceId: WORKSPACE.id }],
    ]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retries an exact Artifact read failure without leaking private text', async () => {
    const user = userEvent.setup();
    const getArtifact = vi
      .fn()
      .mockRejectedValueOnce(new Error('artifact-read-private failure'))
      .mockResolvedValue(ARTIFACT);
    renderApp('/artifacts', makeClient({ core: {}, operations: { 'artifact.read': getArtifact } }));

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, ARTIFACT.title);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load that artifact/i);
    expect(alert).not.toHaveTextContent('artifact-read-private failure');
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    expect(getArtifact.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id, artifactId: ARTIFACT.id }],
      [{ workspaceId: WORKSPACE.id, artifactId: ARTIFACT.id }],
    ]);
  });

  it('imports exact arbitrary file bytes and shows an immutable original download', async () => {
    const user = userEvent.setup();
    const file = new File([new Uint8Array([0, 255, 128, 13, 10])], 'original.bin', {
      type: 'application/octet-stream',
    });
    const fileImport = vi.fn().mockResolvedValue(IMPORT_MUTATION);
    const fileArtifact = ArtifactSchema.parse({
      ...IMPORTED_ARTIFACT,
      content: { format: 'file', mediaType: 'application/octet-stream', byteLength: 5 },
    });
    renderApp(
      '/artifacts',
      makeClient({
        operations: {
          'artifact.import': fileImport,
          'artifact.read': vi.fn().mockResolvedValue(fileArtifact),
        },
      })
    );
    await user.click(await screen.findByRole('button', { name: /^import$/i }));
    await user.upload(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      file as unknown as File
    );
    await user.click(screen.getByRole('button', { name: /^import$/i }));
    await waitFor(() => expect(fileImport).toHaveBeenCalledTimes(1));
    expect(fileImport.mock.calls[0]![0]).toMatchObject({
      title: 'original.bin',
      byteLength: 5,
      mediaType: 'application/octet-stream',
    });
    expect(new Uint8Array(await (fileImport.mock.calls[0]![1] as Blob).arrayBuffer())).toEqual(
      new Uint8Array([0, 255, 128, 13, 10])
    );
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    expect(await screen.findByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${IMPORTED_ARTIFACT.id}/1`
    );
    expect(screen.queryByText(IMPORT_CONTENT)).not.toBeInTheDocument();
  });

  it('shows what an unanswered import would send again, also after coming back', async () => {
    const user = userEvent.setup();
    const send = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
    const client = makeClient({ operations: { 'artifact.import': send } });
    const view = renderApp('/artifacts', client);
    const file = new File([new Uint8Array([7, 8, 9])], 'field-notes.bin', {
      type: 'application/octet-stream',
    });
    await user.click(await screen.findByRole('button', { name: /^Import$/ }));
    await user.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
    const title = screen.getByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Notes from the survey');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await screen.findByText(unknownOutcome.artifactImport);
    const original = structuredClone(send.mock.calls[0]![0]);
    expect(original).toMatchObject({
      title: 'Notes from the survey',
      workspaceId: WORKSPACE.id,
      requestId: expect.any(String),
    });
    expect(send.mock.calls[0]![1]).toBe(file);
    view.unmount();
    renderApp('/artifacts', client);
    expect(await screen.findByText(unknownOutcome.artifactImport)).toBeVisible();
    expect(screen.getByLabelText('Title')).toHaveValue('Notes from the survey');
    expect(screen.getByLabelText('Title')).toBeDisabled();
    expect(screen.getByText(/field-notes\.bin/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeDisabled();
    expect(send).toHaveBeenCalledOnce();
    await repeatChange(user);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]).toEqual([original, file]);
    expect(send.mock.calls[1]![1]).toBe(file);
  });

  it('shows what an unanswered introduction would send again, also after coming back', async () => {
    const user = userEvent.setup();
    const send = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
    const entries = [IMPORTED_ARTIFACT, SECONDARY_IMPORTED_ARTIFACT];
    const client = makeClient({
      operations: {
        'artifact.introduce': send,
        'artifact.list': vi
          .fn()
          .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: entries })),
        'artifact.read': vi
          .fn()
          .mockImplementation(async ({ artifactId }) =>
            entries.find((item) => item.id === artifactId)
          ),
      },
    });
    renderApp('/artifacts', client);
    await chooseIntroduceThread(user);
    const add = () => screen.getByRole('button', { name: 'Add to conversation' });
    const notice = "We don't know if the Artifact was added to the conversation.";
    await user.click(add());
    await screen.findByText(notice);
    const original = structuredClone(send.mock.calls[0]);
    expect(original).toEqual([
      {
        workspaceId: WORKSPACE.id,
        artifactId: IMPORTED_ARTIFACT.id,
        expectedArtifactVersion: IMPORTED_ARTIFACT.version,
        threadId: THREAD.id,
        requestId: expect.any(String),
      },
    ]);
    await openArtifact(user, SECONDARY_IMPORTED_ARTIFACT.title);
    await screen.findByRole('heading', { name: SECONDARY_IMPORTED_ARTIFACT.title });
    await selectListedOption(user, 'Conversation', THREAD_NAME);
    await waitFor(() => expect(add()).toBeEnabled());
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    expect(await screen.findByText(notice)).toBeVisible();
    expect(await screen.findByRole('heading', { name: IMPORTED_ARTIFACT.title })).toBeVisible();
    expect(
      screen.getByText(`Version ${IMPORTED_ARTIFACT.version}`, { selector: 'p' })
    ).toBeVisible();
    const conversation = screen.getByRole('button', { name: `${THREAD_NAME} Conversation` });
    expect(conversation).toHaveTextContent(THREAD_NAME);
    expect(conversation).toBeDisabled();
    expect(add()).toBeDisabled();
    expect(send).toHaveBeenCalledOnce();
    await repeatChange(user);
    await waitFor(() => expect(send.mock.calls).toEqual([original, original]));
  });
  it('reconciles an unknown file import without reading the retained File again', async () => {
    const user = userEvent.setup();
    const file = new File([new Uint8Array([0, 255, 128])], 'retained.bin', {
      type: 'application/octet-stream',
    });
    const fileImport = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Acknowledgement unavailable'))
      .mockResolvedValue(IMPORT_MUTATION);
    const client = makeClient({ operations: { 'artifact.import': fileImport } });
    renderApp('/artifacts', client);
    await user.click(await screen.findByRole('button', { name: /^import$/i }));
    await user.upload(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      file as unknown as File
    );
    await user.click(screen.getByRole('button', { name: /^import$/i }));
    await waitFor(() => expect(fileImport).toHaveBeenCalledTimes(1));
    const unreadable = vi.spyOn(file, 'slice').mockImplementation(() => {
      throw new Error('Original handle unreadable');
    });
    await screen.findByText(unknownOutcome.artifactImport);
    const first = structuredClone(fileImport.mock.calls[0]![0]);
    expect(fileImport.mock.calls[0]![1]).toBe(file);
    await lookAgain(user);
    await screen.findByText('The list is up to date now. Check whether your change is there.');
    vi.mocked(client.operations['artifact.list']).mockResolvedValue({ items: [] });
    await lookAgain(user);
    expect(await screen.findByText('There are no Artifacts in the list now.')).toBeVisible();
    expect(fileImport).toHaveBeenCalledOnce();
    await repeatChange(user);
    await waitFor(() => expect(fileImport).toHaveBeenCalledTimes(2));
    expect(fileImport.mock.calls[1]![0]).toEqual(first);
    expect(fileImport.mock.calls[1]![1]).toBe(file);
    expect(unreadable).not.toHaveBeenCalled();
  });

  it('imports through the current schema then settles from an authoritative list refetch', async () => {
    const user = userEvent.setup();
    const importRead = deferred<ReturnType<typeof ListArtifactsResponseSchema.parse>>();
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }))
      .mockReturnValueOnce(importRead.promise);
    const importWorkspaceArtifact = vi.fn().mockResolvedValue(IMPORT_MUTATION);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},
        operations: { 'artifact.list': listArtifacts, 'artifact.import': importWorkspaceArtifact },
      })
    );

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await submitImport(user);

    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    const command = acceptedImport(importWorkspaceArtifact);
    expect(command).toMatchObject({
      title: IMPORT_TITLE,
      mediaType: 'text/markdown',
      contentDigest: IMPORT_DIGEST,
      byteLength: new TextEncoder().encode(IMPORT_CONTENT).byteLength,
      requestId: expect.any(String),
    });
    expect(await (importWorkspaceArtifact.mock.calls[0]![1] as Blob).text()).toBe(IMPORT_CONTENT);
    await waitFor(() => expect(listArtifacts).toHaveBeenCalledTimes(2));
    expect(screen.getByText(ARTIFACT.title)).toBeInTheDocument();
    expect(screen.queryByText(IMPORT_MUTATION.artifactId)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE)).not.toBeInTheDocument();

    importRead.resolve(ListArtifactsResponseSchema.parse({ items: [ARTIFACT, IMPORTED_ARTIFACT] }));
    expect(await screen.findByText(IMPORT_TITLE)).toBeInTheDocument();
    expect(listArtifacts.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id }],
      [{ workspaceId: WORKSPACE.id }],
    ]);
  });

  it('introduces from listed Threads at the selected Artifact version and settles from the completed Turn item', async () => {
    const user = userEvent.setup();
    const turnRead = deferred<ReturnType<typeof introduceTurn>>();
    const listArtifacts = vi
      .fn()
      .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] }));
    const getTurn = vi.fn().mockReturnValue(turnRead.promise);
    const introduceWorkspaceArtifact = vi.fn().mockResolvedValue(INTRODUCE_MUTATION);
    const { client } = renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': listArtifacts,
          'artifact.introduce': introduceWorkspaceArtifact,
          'turn.read': getTurn,
        },
      })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    expect(
      screen.getByText(/does not send a message to an agent or start work/i)
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /thread id/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: /expected artifact version/i })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
    expect(introduceWorkspaceArtifact).not.toHaveBeenCalled();
    expect(vi.mocked(client.operations['thread.list'])).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.id,
    });
    expect(
      vi
        .mocked(client.operations['thread.list'])
        .mock.calls.every((call) => call[0].workspaceId === WORKSPACE.id)
    ).toBe(true);

    await selectListedOption(user, 'Conversation', THREAD_NAME);
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));

    await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1));
    const command = acceptedIntroduce(introduceWorkspaceArtifact);
    expect(command).toMatchObject({
      expectedArtifactVersion: IMPORTED_ARTIFACT.version,
      requestId: expect.any(String),
    });
    await waitFor(() =>
      expect(getTurn.mock.calls.map(([input]) => input)).toEqual([
        { workspaceId: WORKSPACE.id, threadId: THREAD.id, turnId: INTRODUCE_MUTATION.turnId },
      ])
    );
    expect(screen.queryByText(new RegExp(`added to ${THREAD_NAME}`, 'i'))).not.toBeInTheDocument();
    expect(listArtifacts.mock.calls).toEqual([[{ workspaceId: WORKSPACE.id }]]);

    const matched = introduceItem({
      id: INTRODUCE_MUTATION.itemId,
      artifactId: INTRODUCE_MUTATION.artifactId,
      artifactVersion: INTRODUCE_MUTATION.artifactVersion,
      lastMutationRequestId: command.requestId,
      title: IMPORTED_ARTIFACT.title,
      summary: IMPORTED_ARTIFACT.summary,
    });
    const turn = introduceTurn(matched);
    expect(turn.items).toEqual([matched]);
    expect(matched).toMatchObject({
      id: INTRODUCE_MUTATION.itemId,
      type: 'artifact-reference',
      status: 'completed',
      turnId: INTRODUCE_MUTATION.turnId,
      artifactId: INTRODUCE_MUTATION.artifactId,
      artifactVersion: INTRODUCE_MUTATION.artifactVersion,
      lastMutationRequestId: command.requestId,
    });
    turnRead.resolve(turn);
    expect(await screen.findByText(new RegExp(`added to ${THREAD_NAME}`, 'i'))).toBeInTheDocument();
    expect(getTurn).toHaveBeenCalledTimes(1);
    assertNoLeakedInternals();
  });

  it('does not settle introduction from a mismatched-only authoritative Turn', async () => {
    const user = userEvent.setup();
    const {
      command,
      'turn.read': getTurn,
      'artifact.introduce': introduceWorkspaceArtifact,
      turnRead,
    } = await startImportedIntroduction(user);

    const mismatched = introduceItem({
      id: 'it_00000000-0000-75c3-9cda-f003261c938f',
      artifactId: ARTIFACT.id,
      artifactVersion: ARTIFACT.version,
      lastMutationRequestId: 'req_unrelated_communication',
      title: DISTRACTOR_TITLE,
      summary: DISTRACTOR_SUMMARY,
    });
    const turn = introduceTurn(mismatched);
    expect(turn.items).toEqual([mismatched]);
    expect(mismatched).toMatchObject({
      type: 'artifact-reference',
      status: 'completed',
      turnId: INTRODUCE_TURN_ID,
    });
    expect(mismatched.id).not.toBe(INTRODUCE_MUTATION.itemId);
    expect(mismatched.artifactId).not.toBe(INTRODUCE_MUTATION.artifactId);
    expect(mismatched.lastMutationRequestId).not.toBe(command.requestId);
    await act(async () => {
      turnRead.resolve(turn);
    });
    expect(getTurn).toHaveBeenCalledTimes(1);
    getTurn.mockResolvedValueOnce(introduceTurn(matchedIntroduceItem(command.requestId)));
    await assertFailClosedIntroductionRecovery(introduceWorkspaceArtifact, getTurn);
    expect(await screen.findByText(new RegExp(`added to ${THREAD_NAME}`, 'i'))).toBeVisible();
  });

  it('disables introduction when the selected Workspace has no Threads', async () => {
    const user = userEvent.setup();
    const listThreads = vi.fn().mockResolvedValue(ListThreadsResponseSchema.parse({ items: [] }));
    renderApp(
      '/artifacts',
      makeClient({
        core: {},

        operations: {
          'thread.list': listThreads,
          'artifact.list': vi
            .fn()
            .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] })),
        },
      })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    expect(await screen.findByText(/no conversations/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
    expect(listThreads).toHaveBeenCalledWith({ workspaceId: WORKSPACE.id });
    expect(listThreads.mock.calls.every((call) => call[0].workspaceId === WORKSPACE.id)).toBe(true);
  });

  it('recovers a Thread-list failure without leaking private text', async () => {
    const user = userEvent.setup();
    let failThreads = true;
    const listThreads = vi
      .fn()
      .mockImplementation(() =>
        failThreads
          ? Promise.reject(new Error('th_00000000-0000-7636-a11c-a4196c38d5c6 failure'))
          : Promise.resolve(ListThreadsResponseSchema.parse({ items: [THREAD] }))
      );
    renderApp(
      '/artifacts',
      makeClient({
        core: {},

        operations: {
          'thread.list': listThreads,
          'artifact.list': vi
            .fn()
            .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] })),
        },
      })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load conversations/i);
    expect(alert).not.toHaveTextContent('th_00000000-0000-7636-a11c-a4196c38d5c6 failure');
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();

    failThreads = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await selectListedOption(user, 'Conversation', THREAD_NAME);
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeEnabled();
    expect(listThreads).toHaveBeenCalledWith({ workspaceId: WORKSPACE.id });
  });

  it.each(['import', 'introduce'] as const)(
    'keeps the %s draft through disconnection and uses the request id of its outcome',
    async (command) => {
      const error =
        command === 'import'
          ? new TypeError('import-transport-private failure')
          : await coreFailure(409, 'thread_busy', 'introduce-busy-private failure');
      const user = userEvent.setup();
      const importWorkspaceArtifact = vi.fn().mockRejectedValue(error);
      const introduceWorkspaceArtifact = vi.fn().mockRejectedValue(error);
      const meta = vi.fn().mockResolvedValue({});
      const { queryClient } = renderApp(
        '/artifacts',
        makeClient({
          core: { meta },
          app: {},

          operations: {
            'artifact.import': importWorkspaceArtifact,
            'artifact.introduce': introduceWorkspaceArtifact,
          },
        })
      );

      expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
      if (command === 'import') {
        await submitImport(user);
      } else {
        await chooseIntroduceThread(user);
        await user.click(screen.getByRole('button', { name: /add to conversation/i }));
      }

      const mutation = command === 'import' ? importWorkspaceArtifact : introduceWorkspaceArtifact;
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
      const first =
        command === 'import'
          ? acceptedImport(importWorkspaceArtifact)
          : acceptedIntroduce(introduceWorkspaceArtifact);
      if (command === 'import') {
        expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue(IMPORT_TITLE);
        expect(screen.getByRole('textbox', { name: 'Content' })).toHaveValue(IMPORT_CONTENT);
      }
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        command === 'import' ? unknownOutcome.artifactImport : /couldn't add|busy/i
      );
      expect(alert).not.toHaveTextContent(/private failure/i);
      const press = () =>
        screen.getByRole('button', {
          name: command === 'import' ? repeatLabel : /add to conversation/i,
        });
      expect(press()).toBeEnabled();
      if (command === 'introduce')
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
      await user.click(press());
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      const retried =
        command === 'import'
          ? acceptedImport(importWorkspaceArtifact, 1)
          : acceptedIntroduce(introduceWorkspaceArtifact, 1);
      if (command === 'import') expect(retried).toEqual(first);
      else {
        expect(retried.requestId).not.toBe(first.requestId);
        expect(retried).toEqual({ ...first, requestId: expect.any(String) });
      }
      await disconnectWrites(queryClient, meta);
      await waitFor(() => expect(press()).toBeDisabled());
      await user.click(press());
      expect(mutation).toHaveBeenCalledTimes(2);
    }
  );

  it('disables a stale introduction target after refresh until another eligible Artifact is selected', async () => {
    const user = userEvent.setup();
    const error = await privateError(409, 'stale', 'introduce-stale-private failure');
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] }))
      .mockResolvedValue(
        ListArtifactsResponseSchema.parse({ items: [SECONDARY_IMPORTED_ARTIFACT] })
      );
    const getArtifact = vi
      .fn()
      .mockImplementation(
        ({
          workspaceId: _workspaceId,
          artifactId,
        }: Parameters<CoreClient['operations']['artifact.read']>[0]) => {
          if (artifactId === SECONDARY_IMPORTED_ARTIFACT.id) {
            return Promise.resolve(SECONDARY_IMPORTED_ARTIFACT);
          }
          if (artifactId === IMPORTED_ARTIFACT.id && listArtifacts.mock.calls.length < 2) {
            return Promise.resolve(IMPORTED_ARTIFACT);
          }
          return Promise.reject(new Error(`Artifact not found: ${artifactId}`));
        }
      );
    const introduceWorkspaceArtifact = vi.fn().mockRejectedValue(error);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': listArtifacts,
          'artifact.read': getArtifact,
          'artifact.introduce': introduceWorkspaceArtifact,
        },
      })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await chooseIntroduceThread(user);
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));

    await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1));
    const first = acceptedIntroduce(introduceWorkspaceArtifact);
    expect(first.expectedArtifactVersion).toBe(IMPORTED_ARTIFACT.version);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/stale|no longer current/i);
    expect(alert).not.toHaveTextContent(/private failure/i);
    expect(alert).not.toHaveTextContent('stale');

    const readsBeforeRetry = listArtifacts.mock.calls.length + getArtifact.mock.calls.length;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(listArtifacts.mock.calls.length + getArtifact.mock.calls.length).toBeGreaterThan(
        readsBeforeRetry
      )
    );
    expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(SECONDARY_IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    expect(screen.queryByText(IMPORTED_ARTIFACT.title)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE_V2)).not.toBeInTheDocument();
    expect(screen.queryByText(/version 2/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();

    await openArtifact(user, SECONDARY_IMPORTED_ARTIFACT.title);
    await selectListedOption(user, 'Conversation', THREAD_NAME);
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeEnabled();
    expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1);
  });

  it('refreshes a version-conflicted Artifact then sends a distinct new introduce request', async () => {
    const user = userEvent.setup();
    const error = await privateError(409, 'conflict', 'introduce-conflict-private failure');
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] }))
      .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT_V2] }));
    const getArtifact = vi
      .fn()
      .mockResolvedValueOnce(IMPORTED_ARTIFACT)
      .mockResolvedValue(IMPORTED_ARTIFACT_V2);
    const introduceWorkspaceArtifact = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(INTRODUCE_MUTATION_V2);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': listArtifacts,
          'artifact.read': getArtifact,
          'artifact.introduce': introduceWorkspaceArtifact,
        },
      })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await chooseIntroduceThread(user);
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));

    await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1));
    const first = acceptedIntroduce(introduceWorkspaceArtifact);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/conflict|changed|expected version/i);
    expect(alert).not.toHaveTextContent(/private failure/i);
    expect(alert).not.toHaveTextContent('conflict');

    const readsBeforeRetry = listArtifacts.mock.calls.length + getArtifact.mock.calls.length;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(listArtifacts.mock.calls.length + getArtifact.mock.calls.length).toBeGreaterThan(
        readsBeforeRetry
      )
    );
    expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(IMPORT_TITLE_V2)).toBeInTheDocument();
    expect(await screen.findByText(IMPORT_SUMMARY_V2)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
    await user.click(await screen.findByRole('button', { name: 'View version 2' }));
    expect(await screen.findByText(/revised edition/i)).toBeInTheDocument();
    expect(screen.getByText('Current head: version 2')).toBeInTheDocument();
    expect(screen.queryByText(IMPORT_CONTENT, { exact: true })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));

    await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(2));
    const next = acceptedIntroduce(introduceWorkspaceArtifact, 1);
    expect(next.requestId).not.toBe(first.requestId);
    expect(next.expectedArtifactVersion).toBe(IMPORTED_ARTIFACT_V2.version);
  });

  it.each(['import', 'introduce'] as const)(
    'restores authority before a denied %s can run again',
    async (command) => {
      const user = userEvent.setup();
      const error = await privateError(
        403,
        'workspace_access_denied',
        `${command}-denied-private failure`
      );
      const listWorkspaces = vi
        .fn()
        .mockResolvedValueOnce({
          items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        })
        .mockResolvedValueOnce({
          items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        });
      const importWorkspaceArtifact = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue(IMPORT_MUTATION);
      const introduceWorkspaceArtifact = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue(INTRODUCE_MUTATION);
      renderApp(
        '/artifacts',
        makeClient({
          core: {},
          app: {},

          operations: {
            'artifact.import': importWorkspaceArtifact,
            'artifact.introduce': introduceWorkspaceArtifact,
            'workspace.list': listWorkspaces,
          },
        })
      );

      expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
      if (command === 'import') {
        await submitImport(user);
      } else {
        await chooseIntroduceThread(user);
        await user.click(screen.getByRole('button', { name: /add to conversation/i }));
      }

      const mutation = command === 'import' ? importWorkspaceArtifact : introduceWorkspaceArtifact;
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
      const first =
        command === 'import'
          ? acceptedImport(importWorkspaceArtifact)
          : acceptedIntroduce(introduceWorkspaceArtifact);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/access denied/i);
      expect(alert).not.toHaveTextContent(/private failure/i);
      expect(alert).not.toHaveTextContent('workspace_access_denied');
      const action = screen.getByRole('button', {
        name: command === 'import' ? /^import$/i : /add to conversation/i,
      });
      expect(action).toBeDisabled();

      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
      expect(mutation).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(action).toBeEnabled());

      await user.click(action);
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      const next =
        command === 'import'
          ? acceptedImport(importWorkspaceArtifact, 1)
          : acceptedIntroduce(introduceWorkspaceArtifact, 1);
      expect(next.requestId).not.toBe(first.requestId);
    }
  );

  it('keeps a pending import settlement bound to its source Workspace across a switch', async () => {
    const user = userEvent.setup();
    const importRead = deferred<typeof IMPORT_MUTATION>();
    const importWorkspaceArtifact = vi.fn().mockReturnValue(importRead.promise);
    const { client } = renderApp(
      '/artifacts',
      makeClient({ app: {}, operations: { 'artifact.import': importWorkspaceArtifact } })
    );

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await submitImport(user);
    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    const ws1Command = acceptedImport(importWorkspaceArtifact);

    act(() => {
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id });
    });
    expect(await screen.findByText(ARTIFACT_B.title)).toBeInTheDocument();
    expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        vi
          .mocked(client.operations['artifact.list'])
          .mock.calls.some((call) => call[0].workspaceId === WORKSPACE_B.id)
      ).toBe(true)
    );

    await user.click(screen.getByRole('button', { name: /^import$/i }));
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Ops import draft');
    importRead.resolve(IMPORT_MUTATION);
    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Ops import draft');
    expect(screen.queryByText(IMPORT_MUTATION.artifactId)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE)).not.toBeInTheDocument();
    expect(ws1Command.requestId).toEqual(expect.any(String));
    expect(client.operations['artifact.introduce']).not.toHaveBeenCalled();
  });

  it('clears a selected-Artifact introduction error when switching Artifacts', async () => {
    const user = userEvent.setup();
    const introduceWorkspaceArtifact = vi
      .fn()
      .mockRejectedValue(await privateError(409, 'conflict', 'artifact-a-private failure'));
    renderApp(
      '/artifacts',
      makeClient({ app: {}, operations: { 'artifact.introduce': introduceWorkspaceArtifact } })
    );

    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await chooseIntroduceThread(user);
    await user.click(screen.getByRole('button', { name: /add to conversation/i }));
    await waitFor(() => expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /conflict|changed|expected version/i
    );
    expect(screen.queryByText('artifact-a-private failure')).not.toBeInTheDocument();

    await openArtifact(user, ARTIFACT.title);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('artifact-a-private failure')).not.toBeInTheDocument();
    expect(introduceWorkspaceArtifact).toHaveBeenCalledTimes(1);
  });

  it('keeps a turn-output Artifact ineligible for introduction after a Thread is selected', async () => {
    const user = userEvent.setup();
    const introduceWorkspaceArtifact = vi.fn();
    const { client } = renderApp(
      '/artifacts',
      makeClient({ app: {}, operations: { 'artifact.introduce': introduceWorkspaceArtifact } })
    );

    expect(ARTIFACT.origin.kind).toBe('turn-output');
    expect(ARTIFACT.threadId).toBe('th_00000000-0000-728d-b485-eaf3b3d62ded');
    expect(ARTIFACT.turnId).toBe('tu_00000000-0000-7995-899e-1efea8c86c29');
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, ARTIFACT.title);
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(client.operations['artifact.read']).mock.calls).toEqual([
        [{ workspaceId: WORKSPACE.id, artifactId: ARTIFACT.id }],
      ])
    );

    await selectListedOption(user, 'Conversation', THREAD_NAME);
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
    expect(screen.getByText(/already linked to its producing conversation/i)).toBeInTheDocument();
    expect(introduceWorkspaceArtifact).not.toHaveBeenCalled();
    assertNoLeakedInternals();
  });

  it.each([
    {
      name: 'the exact Artifact read is still loading',
      'artifact.read': () => new Promise(() => {}),
      afterOpen: async () => {
        await waitFor(() => expect(screen.getAllByLabelText('Loading').length).toBeGreaterThan(0));
      },
    },
    {
      name: 'the exact Artifact read failed',
      'artifact.read': () => Promise.reject(new Error('artifact-read-private failure')),
      afterOpen: async () => {
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(/couldn't load that artifact/i);
        expect(alert).not.toHaveTextContent('artifact-read-private failure');
      },
    },
    {
      name: 'the exact Artifact version disagrees with the list row',
      'artifact.read': () => Promise.resolve(IMPORTED_ARTIFACT_V2),
      afterOpen: async (getArtifact: ReturnType<typeof vi.fn>) => {
        await waitFor(() => expect(getArtifact).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(/revised edition/i)).not.toBeInTheDocument();
        expect(screen.getByText(/version 1/i)).toBeInTheDocument();
      },
    },
  ])('disables introduction while $name', async ({ 'artifact.read': getArtifact, afterOpen }) => {
    const user = userEvent.setup();
    const artifactRead = vi.fn().mockImplementation(getArtifact);
    const introduceWorkspaceArtifact = vi.fn();
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': vi
            .fn()
            .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [IMPORTED_ARTIFACT] })),
          'artifact.read': artifactRead,
          'artifact.introduce': introduceWorkspaceArtifact,
        },
      })
    );

    expect(IMPORTED_ARTIFACT.origin.kind).toBe('imported');
    expect(IMPORTED_ARTIFACT.threadId).toBeNull();
    expect(IMPORTED_ARTIFACT.turnId).toBeNull();
    expect(await screen.findByText(IMPORTED_ARTIFACT.title)).toBeInTheDocument();
    await openArtifact(user, IMPORTED_ARTIFACT.title);
    await afterOpen(artifactRead);
    expect(screen.queryByText(/reference to this imported file/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/already linked to its producing conversation/i)
    ).not.toBeInTheDocument();
    await selectListedOption(user, 'Conversation', THREAD_NAME);
    expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
    expect(introduceWorkspaceArtifact).not.toHaveBeenCalled();
    expect(artifactRead.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id, artifactId: IMPORTED_ARTIFACT.id }],
    ]);
    assertNoLeakedInternals();
  });

  it.each([
    {
      name: 'the Turn is not completed',
      turn: (requestId: string) =>
        introduceTurn(matchedIntroduceItem(requestId), { status: 'running' }),
    },
    {
      name: 'the Turn id disagrees with the receipt',
      turn: (requestId: string) =>
        introduceTurn(matchedIntroduceItem(requestId), {
          id: 'tu_00000000-0000-7bf1-990f-799cdaa2a481',
        }),
    },
    {
      name: 'the Turn workspace disagrees with the request',
      turn: (requestId: string) =>
        introduceTurn(matchedIntroduceItem(requestId, WORKSPACE_B.id), {
          workspaceId: WORKSPACE_B.id,
        }),
    },
    {
      name: 'the Turn thread disagrees with the request',
      turn: (requestId: string) =>
        introduceTurn(matchedIntroduceItem(requestId), { threadId: THREAD_B.id }),
    },
    {
      name: 'the Turn has an extra artifact-reference Item',
      turn: (requestId: string) =>
        introduceTurn(matchedIntroduceItem(requestId), {
          extraItems: [
            introduceItem({
              id: 'it_00000000-0000-7048-b30a-c1de0e4abc3e',
              artifactId: ARTIFACT.id,
              artifactVersion: ARTIFACT.version,
              lastMutationRequestId: 'req_unrelated_communication',
              title: DISTRACTOR_TITLE,
              summary: DISTRACTOR_SUMMARY,
            }),
          ],
        }),
    },
    {
      name: 'the completed Item thread disagrees with the request',
      turn: (requestId: string) =>
        introduceTurn(
          introduceItem({
            id: INTRODUCE_MUTATION.itemId,
            artifactId: INTRODUCE_MUTATION.artifactId,
            artifactVersion: INTRODUCE_MUTATION.artifactVersion,
            lastMutationRequestId: requestId,
            title: IMPORTED_ARTIFACT.title,
            summary: IMPORTED_ARTIFACT.summary,
            threadId: THREAD_B.id,
          })
        ),
    },
    {
      name: 'the completed Item workspace disagrees with the request',
      turn: (requestId: string) => {
        const item = introduceItem({
          id: INTRODUCE_MUTATION.itemId,
          artifactId: INTRODUCE_MUTATION.artifactId,
          artifactVersion: INTRODUCE_MUTATION.artifactVersion,
          lastMutationRequestId: requestId,
          title: IMPORTED_ARTIFACT.title,
          summary: IMPORTED_ARTIFACT.summary,
          workspaceId: WORKSPACE_B.id,
        });
        const turn = introduceTurn(item, { workspaceId: WORKSPACE_B.id });
        expect(item.owner.kind).toBe('workspace');
        expect(item.owner.workspaceId).toBe(WORKSPACE_B.id);
        expect(turn.owner.kind).toBe('workspace');
        expect(turn.owner.workspaceId).toBe(WORKSPACE_B.id);
        expect(turn.owner.workspaceId).not.toBe(WORKSPACE.id);
        return turn;
      },
    },
    {
      name: 'the Turn has an extra non-artifact-reference Item',
      turn: (requestId: string) => {
        const extra = extraNonArtifactItem();
        expect(extra.type).not.toBe('artifact-reference');
        const turn = introduceTurn(matchedIntroduceItem(requestId), { extraItems: [extra] });
        expect(turn.items).toHaveLength(2);
        expect(turn.items[1]).toEqual(extra);
        return turn;
      },
    },
  ])('fail-closes introduction when $name', async ({ turn }) => {
    const user = userEvent.setup();
    const {
      command,
      'turn.read': getTurn,
      'artifact.introduce': introduceWorkspaceArtifact,
      turnRead,
    } = await startImportedIntroduction(user);

    await act(async () => {
      turnRead.resolve(turn(command.requestId));
    });
    expect(getTurn).toHaveBeenCalledTimes(1);
    await assertFailClosedIntroductionRecovery(introduceWorkspaceArtifact, getTurn);
    await screen.findByText("Couldn't confirm the addition to the conversation.");
    expect(screen.queryByText(/added to /i)).toBeNull();
  });

  it.each([
    {
      code: 'invalid_request' as const,
      message: /invalid/i,
      status: 400,
    },
    {
      code: 'source_digest_mismatch' as const,
      message: /digest|mismatch/i,
      status: 400,
    },
  ])(
    'continues a $code import from corrected input under a new requestId',
    async ({ code, message, status }) => {
      const user = userEvent.setup();
      const { first, 'artifact.import': importWorkspaceArtifact } = await startTypedCommandFailure(
        user,
        'import',
        await privateError(status, code, `${code}-private failure`),
        true
      );
      if (!('contentDigest' in first)) throw new Error('expected an Artifact import command');

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(alert).not.toHaveTextContent(/private failure/i);
      expect(alert).not.toHaveTextContent(code);
      expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue(IMPORT_TITLE);
      expect(screen.getByRole('textbox', { name: 'Content' })).toHaveValue(IMPORT_CONTENT);

      const content = screen.getByRole('textbox', { name: 'Content' });
      await user.clear(content);
      await user.click(content);
      await user.paste(IMPORT_CONTENT_V2);
      await user.click(screen.getByRole('button', { name: /^import$/i }));

      await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(2));
      const next = acceptedImport(importWorkspaceArtifact, 1);
      expect(next.requestId).not.toBe(first.requestId);
      expect(next).toMatchObject({
        title: IMPORT_TITLE,
        mediaType: 'text/markdown',
        byteLength: new TextEncoder().encode(IMPORT_CONTENT_V2).byteLength,
      });
      expect(next.contentDigest).not.toBe(first.contentDigest);
      assertNoLeakedInternals();
    }
  );

  it.each([
    {
      command: 'import' as const,
      status: 409,
      code: 'recovery_required',
      message: /recovery required/i,
    },
    {
      command: 'introduce' as const,
      status: 400,
      code: 'invalid_request',
      message: /invalid/i,
    },
    {
      command: 'introduce' as const,
      status: 409,
      code: 'recovery_required',
      message: /recovery required/i,
    },
  ])(
    'fail-closes typed $command $code without a mutation retry',
    async ({ command, status, code, message }) => {
      const user = userEvent.setup();
      const { mutation } = await startTypedCommandFailure(
        user,
        command,
        await privateError(status, code, `${code}-private failure`),
        false
      );

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(alert).not.toHaveTextContent(/private failure/i);
      expect(alert).not.toHaveTextContent(code);
      expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      if (command === 'import') {
        expect(screen.getByRole('button', { name: /^import$/i })).toBeDisabled();
      } else {
        expect(screen.getByRole('button', { name: /add to conversation/i })).toBeDisabled();
        expect(
          screen.queryByText(new RegExp(`added to ${THREAD_NAME}`, 'i'))
        ).not.toBeInTheDocument();
      }
      expect(mutation).toHaveBeenCalledTimes(1);
      assertNoLeakedInternals();
    }
  );

  it.each(['import', 'introduce'] as const)(
    'retries $command idempotency_key_conflict only after refresh and a new explicit request',
    async (command) => {
      const user = userEvent.setup();
      const {
        first,
        'artifact.read': getArtifact,
        'artifact.import': importWorkspaceArtifact,
        'artifact.introduce': introduceWorkspaceArtifact,
        'artifact.list': listArtifacts,
        mutation,
      } = await startTypedCommandFailure(
        user,
        command,
        await privateError(
          409,
          'idempotency_key_conflict',
          'idempotency_key_conflict-private failure'
        ),
        true
      );

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/conflict/i);
      expect(alert).not.toHaveTextContent(/private failure/i);
      expect(alert).not.toHaveTextContent('idempotency_key_conflict');

      const readsBeforeRetry = listArtifacts.mock.calls.length + getArtifact.mock.calls.length;
      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(listArtifacts.mock.calls.length + getArtifact.mock.calls.length).toBeGreaterThan(
          readsBeforeRetry
        )
      );
      expect(mutation).toHaveBeenCalledTimes(1);

      const action = screen.getByRole('button', {
        name: command === 'import' ? /^import$/i : /add to conversation/i,
      });
      await user.click(action);
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      const next =
        command === 'import'
          ? acceptedImport(importWorkspaceArtifact, 1)
          : acceptedIntroduce(introduceWorkspaceArtifact, 1);
      expect(next.requestId).not.toBe(first.requestId);
      assertNoLeakedInternals();
    }
  );

  it.each([
    { name: 'Markdown', request: MULTILINE_MARKDOWN_IMPORT },
    { name: 'plain text', request: MULTILINE_PLAIN_IMPORT },
    { name: 'JSON', request: MULTILINE_JSON_IMPORT },
  ])('imports exact multiline $name through an accessible textarea', async ({ request }) => {
    const user = userEvent.setup();
    const importWorkspaceArtifact = vi.fn().mockResolvedValue(IMPORT_MUTATION);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': vi
            .fn()
            .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] })),
          'artifact.import': importWorkspaceArtifact,
        },
      })
    );

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await submitMultilineImport(user, {
      title: request.title,
      mediaType: request.mediaType,
      content: request.content,
    });

    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    expect(acceptedImport(importWorkspaceArtifact)).toMatchObject({
      title: request.title,
      mediaType: request.mediaType,
      byteLength: new TextEncoder().encode(request.content).byteLength,
      contentDigest: request.contentDigest,
      requestId: expect.any(String),
    });
    expect(await (importWorkspaceArtifact.mock.calls[0]![1] as Blob).text()).toBe(request.content);
    assertNoLeakedInternals();
  });

  it('retains cached Artifact rows when an authoritative list refetch rejects', async () => {
    const user = userEvent.setup();
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }))
      .mockRejectedValueOnce(new Error('list-refetch-private failure'))
      .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }));
    const importWorkspaceArtifact = vi.fn().mockResolvedValue(IMPORT_MUTATION);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},
        operations: { 'artifact.list': listArtifacts, 'artifact.import': importWorkspaceArtifact },
      })
    );

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await submitImport(user);
    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listArtifacts).toHaveBeenCalledTimes(2));

    expect(screen.getByText(ARTIFACT.title)).toBeInTheDocument();
    expect(screen.queryByText(IMPORT_MUTATION.artifactId)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE)).not.toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load artifacts|status may be stale/i);
    expect(alert).not.toHaveTextContent('list-refetch-private failure');
    expect(screen.getByRole('button', { name: /^import$/i })).toBeDisabled();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listArtifacts).toHaveBeenCalledTimes(3));
    expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1);
    expect(listArtifacts.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE.id }],
      [{ workspaceId: WORKSPACE.id }],
      [{ workspaceId: WORKSPACE.id }],
    ]);
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /^import$/i })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    assertNoLeakedInternals();
  });

  it('fail-closes cached Artifact content after a denied list refetch and recovers through Workspace discovery', async () => {
    const user = userEvent.setup();
    const recoveredArtifacts = deferred<ReturnType<typeof ListArtifactsResponseSchema.parse>>();
    const listWorkspaces = vi.fn().mockResolvedValue({
      items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
        membershipStatus: 'active' as const,
        accessCause: 'membership' as const,
        workspace,
        isOwner: true,
        membershipRevision: 1,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        registryRevision: 1,
      })),
    });
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }))
      .mockRejectedValueOnce(
        await privateError(403, 'workspace_access_denied', 'list-refetch-denied-private failure')
      )
      .mockReturnValueOnce(recoveredArtifacts.promise);
    const getArtifact = vi.fn().mockResolvedValue(ARTIFACT);
    const importWorkspaceArtifact = vi.fn().mockResolvedValue(IMPORT_MUTATION);
    renderApp(
      '/artifacts',
      makeClient({
        core: {},
        app: {},

        operations: {
          'artifact.list': listArtifacts,
          'artifact.read': getArtifact,
          'artifact.import': importWorkspaceArtifact,
          'workspace.list': listWorkspaces,
        },
      })
    );

    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    expect(screen.getByText(ARTIFACT.summary as string)).toBeInTheDocument();
    await openArtifact(user, ARTIFACT.title);
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    expect(listWorkspaces).toHaveBeenCalledTimes(1);

    await submitImport(user);
    await waitFor(() => expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listArtifacts).toHaveBeenCalledTimes(2));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/access denied/i);
    expect(alert).not.toHaveTextContent(/private failure/i);
    expect(alert).not.toHaveTextContent('workspace_access_denied');
    expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();
    expect(screen.queryByText(ARTIFACT.summary as string)).not.toBeInTheDocument();
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_MUTATION.artifactId)).not.toBeInTheDocument();
    expect(screen.queryByText(IMPORT_TITLE)).not.toBeInTheDocument();
    for (const name of [/^import$/i, /add to conversation/i]) {
      const action = screen.queryByRole('button', { name });
      if (action) expect(action).toBeDisabled();
    }
    expect(listWorkspaces).toHaveBeenCalledTimes(1);
    assertNoLeakedInternals();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(listArtifacts).toHaveBeenCalledTimes(3));
    expect(importWorkspaceArtifact).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(ARTIFACT.title)).not.toBeInTheDocument();
    expect(screen.queryByText(ARTIFACT.summary as string)).not.toBeInTheDocument();
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();
    expect(screen.queryByText('list-refetch-denied-private failure')).not.toBeInTheDocument();

    recoveredArtifacts.resolve(ListArtifactsResponseSchema.parse({ items: [ARTIFACT] }));
    expect(await screen.findByText(ARTIFACT.title)).toBeInTheDocument();
    expect(screen.getByText(ARTIFACT.summary as string)).toBeInTheDocument();
    expect(screen.queryByText(PREVIEW_BODY)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /^import$/i })).toBeEnabled());
    await openArtifact(user, ARTIFACT.title);
    await waitFor(() => expect(getArtifact).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(PREVIEW_BODY)).toBeInTheDocument();
    assertNoLeakedInternals();
  });
});

describe('isAuthoritativeIntroduceItem workspace admission', () => {
  it('returns false for a server-owned Turn without throwing', () => {
    const requestId = 'req_boundary_introduce';
    const item = matchedIntroduceItem(requestId);
    const workspaceTurn = introduceTurn(item);
    const turn = {
      ...workspaceTurn,
      owner: { kind: 'server' as const },
      items: workspaceTurn.items.map((entry) => ({ ...entry, owner: { kind: 'server' as const } })),
    } as typeof workspaceTurn;
    expect(
      isAuthoritativeIntroduceItem(
        {
          result: INTRODUCE_MUTATION,
          turn,
          input: {
            workspaceId: WORKSPACE.id,
            threadId: THREAD.id,
            artifactId: IMPORTED_ARTIFACT.id,
            expectedArtifactVersion: IMPORTED_ARTIFACT.version,
            requestId,
          },
        },
        requestId
      )
    ).toBe(false);
  });
});

function register_ArtifactPreview_test_tsx_0() {
  const TIMESTAMP = '2026-10-20T09:00:00.000Z';

  const WORKSPACE = WorkspaceRecordSchema.parse({
    id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
    name: 'Market research',
    kind: 'research',
    status: 'active',
    counts: { threadCount: 0, artifactCount: 3, knowledgeEntryCount: 0 },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  });

  const IMAGE_TITLE = 'Quarterly chart';

  const IMAGE_ID = 'ar_00000000-0000-7c11-8e01-3f5d7a9b2c40';

  const IMAGE_DIGEST = `sha256:${'1'.repeat(64)}`;

  const PDF_TITLE = 'Quarterly report';

  const PDF_ID = 'ar_00000000-0000-7a11-9c7e-4d2f6b8a1c35';

  const PDF_DIGEST = `sha256:${'2'.repeat(64)}`;

  const PDF_MEDIA_TYPE = 'application/pdf';

  const PDF_SIZE = 12_345;

  const REPORT_TITLE = 'Runbook notes';

  const REPORT_ID = 'ar_00000000-0000-7d22-8b3a-5e6f7c8d9a01';

  const REPORT_DIGEST = `sha256:${'3'.repeat(64)}`;

  type Artifact = ReturnType<typeof ArtifactSchema.parse>;

  /** Imported binary artifact with an exact media type and byte length. */
  function importedFile(input: {
    id: string;
    title: string;
    mediaType: string;
    byteLength: number;
    digest: string;
    requestId: string;
  }): Artifact {
    return ArtifactSchema.parse({
      id: input.id,
      workspaceId: WORKSPACE.id,
      threadId: null,
      turnId: null,
      kind: 'file',
      title: input.title,
      status: 'ready',
      summary: null,
      version: 1,
      content: {
        format: 'file',
        mediaType: input.mediaType,
        byteLength: input.byteLength,
      },
      contentDigest: input.digest,
      lastMutationRequestId: input.requestId,
      origin: {
        kind: 'imported',
        sourceKind: 'direct-import',
        sourceId: input.requestId,
        sourceDigest: input.digest,
        actor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        requestId: input.requestId,
        recordedAt: TIMESTAMP,
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    });
  }

  /** Work-produced report artifact used to prove filtering by kind. */
  function reportArtifact(): Artifact {
    return ArtifactSchema.parse({
      id: REPORT_ID,
      workspaceId: WORKSPACE.id,
      threadId: 'th_00000000-0000-7795-b51b-fdaf75668bc1',
      turnId: 'tu_00000000-0000-7995-899e-1efea8c86c29',
      kind: 'report',
      title: REPORT_TITLE,
      status: 'ready',
      summary: 'Operator notes.',
      version: 1,
      content: { format: 'markdown', body: '# Runbook notes' },
      contentDigest: REPORT_DIGEST,
      lastMutationRequestId: 'req_runbook',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7795-b51b-fdaf75668bc1',
        turnId: 'tu_00000000-0000-7995-899e-1efea8c86c29',
        requestId: 'req_runbook',
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    });
  }

  const IMAGE = importedFile({
    id: IMAGE_ID,
    title: IMAGE_TITLE,
    mediaType: 'image/png',
    byteLength: 2_048,
    digest: IMAGE_DIGEST,
    requestId: 'req_chart',
  });

  const PDF = importedFile({
    id: PDF_ID,
    title: PDF_TITLE,
    mediaType: PDF_MEDIA_TYPE,
    byteLength: PDF_SIZE,
    digest: PDF_DIGEST,
    requestId: 'req_report',
  });

  const REPORT = reportArtifact();

  type MethodOverrides = Partial<Record<string, unknown>>;

  /** Build a fake CoreClient over one exact artifact list. */
  function makeClient(artifacts: Artifact[], overrides: { operations?: MethodOverrides } = {}) {
    const client = {
      core: { meta: vi.fn().mockResolvedValue({}) },
      app: {},
      artifactFiles: {
        import: vi.fn().mockResolvedValue({ artifactId: PDF_ID, artifactVersion: 1 }),
        browserDownloadUrl: ({
          artifactId,
          artifactVersion,
        }: {
          artifactId: string;
          artifactVersion: number;
        }) => `/download/${artifactId}/${artifactVersion}`,
      },
      operations: {
        'thread.list': vi.fn().mockResolvedValue(ListThreadsResponseSchema.parse({ items: [] })),
        'artifact.list': vi
          .fn()
          .mockResolvedValue(ListArtifactsResponseSchema.parse({ items: artifacts })),
        'artifact.read': vi.fn().mockImplementation(({ artifactId }: { artifactId: string }) => {
          const record = artifacts.find((item) => item.id === artifactId);
          return record
            ? Promise.resolve(record)
            : Promise.reject(new Error(`Artifact not found: ${artifactId}`));
        }),
        'artifact.version-list': vi.fn().mockResolvedValue({ items: [] }),
        'artifact.import': vi.fn(),
        'artifact.introduce': vi.fn(),
        'turn.read': vi.fn(),
        ...overrides.operations,
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            {
              membershipStatus: 'active' as const,
              accessCause: 'membership' as const,
              workspace: WORKSPACE,
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            },
          ],
        }),
      },
    } as unknown as CoreClient;
    return client;
  }

  /** Render the product route that hosts the Artifacts screen. */
  function renderApp(client: CoreClient) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = (children: ReactNode) => (
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/artifacts']}>{children}</MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
    render(wrapper(<AppRoutes />));
    return { client, queryClient };
  }

  /** Open one listed artifact by its product title. */
  async function openArtifact(user: ReturnType<typeof userEvent.setup>, title: string) {
    await user.click(await screen.findByRole('button', { name: new RegExp(title) }));
  }

  /** The Download control, whether the screen renders it as a link or a button. */
  function downloadControl() {
    return (
      screen.queryByRole('link', { name: /download/i }) ??
      screen.queryByRole('button', { name: /download/i })
    );
  }

  describe('artifact preview by media type', () => {
    it('renders an image for an image fixture', async () => {
      const user = userEvent.setup();
      renderApp(makeClient([IMAGE]));
      await openArtifact(user, IMAGE_TITLE);
      const images = await screen.findAllByRole('img');
      expect(
        images.some(
          (image) =>
            (image.getAttribute('src') ?? '').includes(IMAGE_ID) ||
            (image.getAttribute('alt') ?? '').includes(IMAGE_TITLE)
        )
      ).toBe(true);
    });

    it('renders name, size, and Download for a pdf fixture without a page image', async () => {
      const user = userEvent.setup();
      renderApp(makeClient([PDF]));
      await openArtifact(user, PDF_TITLE);
      await waitFor(() => expect(screen.getAllByText(PDF_TITLE).length).toBeGreaterThan(0));
      expect(screen.getAllByText(/\d[\d.,]*\s?(?:bytes|B|KB|MB)/i).length).toBeGreaterThan(0);
      expect(downloadControl()).not.toBeNull();
      expect(
        screen
          .queryAllByRole('img')
          .some(
            (image) =>
              (image.getAttribute('src') ?? '').includes(PDF_ID) ||
              (image.getAttribute('alt') ?? '').includes(PDF_TITLE)
          )
      ).toBe(false);
    });
  });

  describe('artifact import action', () => {
    it('offers no Media type field and names the import action Import', async () => {
      const user = userEvent.setup();
      renderApp(makeClient([IMAGE, PDF, REPORT]));
      await screen.findByText(IMAGE_TITLE);
      const importAction = screen.getByRole('button', { name: 'Import' });
      await user.click(importAction);
      expect(screen.queryByRole('textbox', { name: 'Media type' })).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Import' }).length).toBeGreaterThan(0);
    });
  });

  describe('artifact list filter', () => {
    it('matches title and kind and hides a non-matching title', async () => {
      const user = userEvent.setup();
      renderApp(makeClient([IMAGE, PDF, REPORT]));
      await screen.findByText(IMAGE_TITLE);
      const filter = screen.getByLabelText(/filter/i);

      await user.type(filter, 'file');
      expect(screen.queryByText(REPORT_TITLE)).not.toBeInTheDocument();
      expect(screen.getByText(IMAGE_TITLE)).toBeInTheDocument();
      expect(screen.getByText(PDF_TITLE)).toBeInTheDocument();

      await user.clear(filter);
      await user.type(filter, 'chart');
      expect(screen.getByText(IMAGE_TITLE)).toBeInTheDocument();
      expect(screen.queryByText(REPORT_TITLE)).not.toBeInTheDocument();
      expect(screen.queryByText(PDF_TITLE)).not.toBeInTheDocument();
    });
  });

  describe('artifact details', () => {
    it('hides the media type, digest, and raw id until Details is opened', async () => {
      const user = userEvent.setup();
      renderApp(makeClient([PDF]));
      await openArtifact(user, PDF_TITLE);

      expect(screen.queryByText(/application\/pdf/)).not.toBeInTheDocument();
      expect(screen.queryByText(/sha256:/)).not.toBeInTheDocument();
      expect(screen.queryByText(/ar_00000000-0000-7a11/)).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /^details$/i }));

      expect(screen.getByText(/application\/pdf/)).toBeInTheDocument();
      expect(screen.getByText(/sha256:/)).toBeInTheDocument();
      expect(screen.getByText(/ar_00000000-0000-7a11/)).toBeInTheDocument();
    });
  });

  describe('artifact list pagination', () => {
    it('offers no next-page or load-more control without a list cursor', async () => {
      renderApp(makeClient([IMAGE, PDF, REPORT]));
      await screen.findByText(IMAGE_TITLE);
      expect(
        screen.queryByRole('button', { name: /next page|load more|show more|more artifacts/i })
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('link', { name: /next page|load more|show more|more artifacts/i })
      ).not.toBeInTheDocument();
    });
  });
}
it('returns focus to Import when the import card is cancelled', async () => {
  const user = userEvent.setup();
  renderApp('/artifacts', makeClient());
  await user.click(await screen.findByRole('button', { name: 'Import' }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import' })).toHaveFocus());
});

it('returns focus to the artifact row when Back closes the phone preview', async () => {
  const user = userEvent.setup();
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  try {
    renderApp('/artifacts', makeClient());
    const row = await screen.findByRole('button', { name: /Weekly competitor summary/ });
    await user.click(row);
    await user.click(await screen.findByRole('button', { name: 'Back' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Weekly competitor summary/ })).toHaveFocus()
    );
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});

register_ArtifactPreview_test_tsx_0();

it('withholds Import and Add to conversation on an archived Workspace while keeping filter, preview, and version inspection available', async () => {
  const user = userEvent.setup();
  const archivedWorkspace = WorkspaceRecordSchema.parse({
    id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
    name: 'Market research',
    kind: 'general',
    status: 'archived',
    counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  });
  const archivedList = vi.fn().mockResolvedValue({
    items: [
      {
        membershipStatus: 'active' as const,
        accessCause: 'membership' as const,
        workspace: archivedWorkspace,
        isOwner: true,
        membershipRevision: 1,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        registryRevision: 1,
      },
    ],
  });

  useWorkspaceStore.setState({ currentWorkspaceId: archivedWorkspace.id });
  renderApp(
    '/artifacts',
    makeClient({
      operations: {
        'artifact.list': vi.fn().mockResolvedValue({ items: [] }),
        'workspace.list': archivedList,
      },
    })
  );
  const emptyMain = await screen.findByRole('main', { name: 'Workspace' });
  expect(await within(emptyMain).findByText('No artifacts')).toBeInTheDocument();
  expect(within(emptyMain).getByText('This Workspace is archived, read only.')).toBeInTheDocument();
  expect(within(emptyMain).queryByText(/Import a file or ask an agent/i)).not.toBeInTheDocument();
  expect(within(emptyMain).queryByRole('button', { name: 'Import' })).not.toBeInTheDocument();

  document.body.innerHTML = '';
  useWorkspaceStore.setState({ currentWorkspaceId: archivedWorkspace.id });
  renderApp('/artifacts', makeClient({ operations: { 'workspace.list': archivedList } }));
  const populatedMain = await screen.findByRole('main', { name: 'Workspace' });
  const row = await within(populatedMain).findByRole('button', {
    name: /Imported weekly summary/,
  });
  expect(within(populatedMain).queryByRole('button', { name: 'Import' })).not.toBeInTheDocument();
  expect(within(populatedMain).getByLabelText(/Filter/i)).toBeEnabled();
  await user.click(row);
  expect(
    await within(populatedMain).findByRole('link', { name: 'Download original' })
  ).toBeInTheDocument();
  expect(
    within(populatedMain).queryByRole('button', { name: 'Add to conversation' })
  ).not.toBeInTheDocument();
  const createNext = within(populatedMain).queryByRole('button', { name: 'Create next version' });
  if (createNext) expect(createNext).toBeDisabled();
});

checkForms(
  [
    {
      id: 'Artifact import',
      operation: 'artifact.import',
      oneField: true,
      async open(user, oneField) {
        const write = vi.fn().mockResolvedValue(IMPORT_MUTATION);
        const denied = await coreFailure(403, 'workspace_access_denied', 'Access denied.');
        const { mounted } = renderApp(
          '/artifacts',
          makeClient({ operations: { 'artifact.import': write } })
        );
        await user.click(await screen.findByRole('button', { name: 'Import' }));
        const title = textField(user, 'Title');
        const content = textField(user, 'Content');
        return {
          visit: {
            mounted,
            fields: () => [title.field(), content.field()],
            async reopen() {
              if (!screen.queryByLabelText('Title'))
                await user.click(await screen.findByRole('button', { name: 'Import' }));
            },
          },
          calls: write.mock.calls,
          write,
          refusal: denied,
          async after(lost) {
            if (!lost) await user.click(await screen.findByRole('button', { name: 'Try again' }));
          },
          async fill(pass) {
            await title.fill(pass === 1 ? 'Weekly report' : 'New report');
            if (!oneField || pass === 1) await content.fill(pass === 1 ? IMPORT_CONTENT : 'beta');
            expect(content.read()).toBe(pass === 1 || oneField ? IMPORT_CONTENT : 'beta');
            expect(
              screen.getByText(pass === 1 || oneField ? 'text/markdown' : 'text/plain')
            ).toBeVisible();
          },
          read: () => ({
            workspaceId: WORKSPACE.id,
            title: title.read(),
            mediaType: screen.getByText(/^text\/(markdown|plain)$/).textContent,
            byteLength: new TextEncoder().encode(content.read()).length,
            contentDigest:
              content.read() === IMPORT_CONTENT
                ? IMPORT_DIGEST
                : 'sha256:f44e64e75f3948e9f73f8dfa94721c4ce8cbb4f265c4790c702b2d41cfbf2753',
          }),
          request([command]) {
            const { requestId, ...input } = command as { requestId: string };
            return { requestId, input };
          },
          async press() {
            const shown = content.read();
            const next = write.mock.calls.length;
            await user.click(screen.getByRole('button', { name: 'Import' }));
            await waitFor(() => expect(write.mock.calls.length).toBe(next + 1));
            expect(await (write.mock.calls[next]![1] as Blob).text()).toBe(shown);
          },
        };
      },
    },
    {
      id: 'Add to conversation',
      operation: 'artifact.introduce',
      async open(user) {
        const write = vi.fn().mockResolvedValue(INTRODUCE_MUTATION);
        const denied = await coreFailure(403, 'workspace_access_denied', 'Access denied.');
        const other = { ...THREAD_B, owner: THREAD.owner, name: 'Second discussion' };
        const { mounted } = renderApp(
          '/artifacts',
          makeClient({
            operations: {
              'artifact.introduce': write,
              'thread.list': vi.fn().mockResolvedValue({ items: [THREAD, other] }),
            },
          })
        );
        await openArtifact(user, IMPORTED_ARTIFACT.title);
        await screen.findByText(IMPORT_CONTENT);
        const conversation = () =>
          screen.getByRole('button', { name: /Conversation$/i, expanded: false });
        return {
          visit: {
            mounted,
            fields: () => [conversation()],
            async reopen() {
              await openArtifact(user, IMPORTED_ARTIFACT.title);
              await screen.findByText(IMPORT_CONTENT);
            },
          },
          calls: write.mock.calls,
          write,
          refusal: denied,
          ownNotice: "Couldn't confirm the addition to the conversation.",
          async after(lost) {
            if (!lost) await user.click(await screen.findByRole('button', { name: 'Try again' }));
          },
          async fill(pass) {
            await waitFor(() => expect(conversation()).toBeEnabled());
            await user.click(conversation());
            const name = pass === 1 ? THREAD_NAME : other.name;
            await user.click(await screen.findByRole('option', { name }));
            expect(conversation()).toHaveTextContent(name);
          },
          read: () => ({
            workspaceId: WORKSPACE.id,
            artifactId: IMPORTED_ARTIFACT.id,
            expectedArtifactVersion: IMPORTED_ARTIFACT.version,
            threadId: conversation().textContent?.includes(THREAD_NAME) ? THREAD.id : other.id,
          }),
          press: () => user.click(screen.getByRole('button', { name: 'Add to conversation' })),
        };
      },
    },
  ],
  { revisit: true }
);
