import {
  type ConfigReadSet,
  KnowledgeDerivedIndexesResponseSchema,
  operationHttpPath,
  ThreadDashboardResponseSchema,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import {
  allocateEntityId,
  deriveEntityId,
  ProductTurnSchema,
  ThreadSchema,
} from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { checkForms, renderForm } from '../../test/form-check';
import {
  knowledgeNotebookPageFixture,
  knowledgeNotebookPageWithEdits,
} from '../../test/knowledge-fixtures';
import { coreFailure } from '../../test/operation-failure';
import {
  failedResultRead,
  holdDeadline,
  leaveChange,
  lookAgain,
  pressPastDeadline,
  repeatChange,
  repeatLabel,
  retryResultRead,
  unknownOutcome,
} from '../../test/sent-change';
import { credentialsKey } from '../account/session';
import { chatKeys } from '../chat/data';
import { anchorFromSearch } from '../chat/timeline/window';
import { useWorkspaceStore } from '../workspace-store';
import { type WorkspaceCatalogSummary, workspaceKeys } from './data';
import { patchKnowledgePageTitleBody } from './knowledge-okf';

const TIMESTAMP_OLD = '2026-07-21T10:00:00.000Z';
const TIMESTAMP_NEW = '2026-07-21T11:00:00.000Z';
const WORKSPACE_COUNTS = {
  threadCount: 0,
  artifactCount: 0,
  knowledgeEntryCount: 0,
} as const;
const WORKSPACE_A = {
  id: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  name: 'Market research',
  kind: 'general',
  status: 'active',
  counts: WORKSPACE_COUNTS,
  createdAt: TIMESTAMP_OLD,
  updatedAt: TIMESTAMP_NEW,
} as const;
const WORKSPACE_B = {
  id: 'ws_00000000-0000-7fee-b878-266b367d3b31',
  name: 'Second workspace',
  kind: 'general',
  status: 'active',
  counts: WORKSPACE_COUNTS,
  createdAt: TIMESTAMP_OLD,
  updatedAt: TIMESTAMP_NEW,
} as const;

const WORKSPACE_A_KNOWLEDGE_BASE_ID = 'kb_0190f4c8-0000-7000-8000-000000000001';
const WORKSPACE_B_KNOWLEDGE_BASE_ID = 'kb_0190f4c8-0000-7000-8000-000000000002';
const SERVER_KNOWLEDGE_BASE_ID = 'kb_0190f4c8-0000-7000-8000-000000000003';

function workspaceKnowledgePageScope(workspaceId: string): string {
  return `page/workspace/${workspaceId}/${workspaceId === WORKSPACE_B.id ? WORKSPACE_B_KNOWLEDGE_BASE_ID : WORKSPACE_A_KNOWLEDGE_BASE_ID}`;
}

const APPROVAL_ROW = {
  id: 'approval:ap1',
  kind: 'approval',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  itemId: 'it_00000000-0000-7596-a3e2-be317d999ead',
  title: 'Scout asks to sign in to the vendor portal',
  summary: 'To pull competitor pricing.',
  severity: 'needs_input',
  createdAt: TIMESTAMP_OLD,
  recommendedAction: 'Review and respond to the approval request.',
  source: {
    type: 'approval',
    approvalRequestId: 'ap1',
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    itemId: 'it_00000000-0000-7596-a3e2-be317d999ead',
  },
  actions: [
    {
      kind: 'grant_approval',
      label: 'Approve',
      method: 'POST',
      href: operationHttpPath('approval.respond'),
    },
    {
      kind: 'deny_approval',
      label: 'Skip',
      method: 'POST',
      href: operationHttpPath('approval.respond'),
    },
    {
      kind: 'open_thread',
      label: 'Open',
      method: 'GET',
      href: '/api/workspaces/ws_00000000-0000-73c3-900f-8d310e4ba201/threads/th_00000000-0000-70a0-9cde-4561f64881c6',
    },
  ],
};

const OPEN_ONLY_ROW = {
  id: 'question:q1',
  kind: 'question',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  threadId: 'th_00000000-0000-7c00-b9fc-382312fdf476',
  turnId: 'tu_00000000-0000-7229-8099-120c4bdc703e',
  itemId: 'it_00000000-0000-785f-a82d-59daa7b54760',
  title: 'Answer required',
  summary: 'Which market segment should we prioritize?',
  severity: 'needs_input',
  createdAt: TIMESTAMP_NEW,
  recommendedAction: 'Answer the question before the worker can continue.',
  source: {
    type: 'protocol_item',
    itemType: 'user-input-request',
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    threadId: 'th_00000000-0000-7c00-b9fc-382312fdf476',
    turnId: 'tu_00000000-0000-7229-8099-120c4bdc703e',
    itemId: 'it_00000000-0000-785f-a82d-59daa7b54760',
  },
  actions: [
    {
      kind: 'answer_question',
      label: 'Answer',
      method: 'POST',
      href: '/api/app/operations/question.answer',
    },
    {
      kind: 'open_thread',
      label: 'Open',
      method: 'GET',
      href: '/api/workspaces/ws_00000000-0000-73c3-900f-8d310e4ba201/threads/th_00000000-0000-7c00-b9fc-382312fdf476',
    },
  ],
};

const ARTIFACT_INSPECTION_ROW = {
  id: 'artifact-review:rev1',
  kind: 'artifact_review',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  threadId: 'th_00000000-0000-7bc1-aed1-ff6f35ab7b65',
  title: 'Review worker output',
  artifactId: 'ar_00000000-0000-74db-816f-1af8204a4ae4',
  artifactVersion: 1,
  summary: 'Inspect this exact Artifact version before choosing a verdict.',
  severity: 'needs_input',
  createdAt: TIMESTAMP_OLD,
  recommendedAction: 'Inspect this exact Artifact version through its owning API.',
  source: {
    type: 'artifact_review',
    reviewId: 'rev1',
    artifactId: 'ar_00000000-0000-74db-816f-1af8204a4ae4',
    artifactVersion: 1,
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    threadId: 'th_00000000-0000-7bc1-aed1-ff6f35ab7b65',
  },
  actions: [
    {
      kind: 'open_artifact',
      label: 'Open artifact',
      method: 'POST',
      href: '/api/app/operations/artifact.read',
    },
  ],
};

const READ_ONLY_ITEM = 'it_00000000-0000-7596-a3e2-be317d999eae';
const SECOND_ITEM = 'it_00000000-0000-7596-a3e2-be317d999eaf';
const DISABLED_APPROVAL_ROW = {
  ...APPROVAL_ROW,
  id: 'approval:ap_disabled',
  itemId: READ_ONLY_ITEM,
  title: 'Read-only approval',
  source: {
    ...APPROVAL_ROW.source,
    approvalRequestId: 'ap_disabled',
    itemId: READ_ONLY_ITEM,
  },
  actions: APPROVAL_ROW.actions.map((action) =>
    action.kind === 'grant_approval' || action.kind === 'deny_approval'
      ? { ...action, disabled: true, reason: 'Viewer cannot decide this approval.' }
      : action
  ),
};

const AGENT_READY = {
  id: 'agent_ledger',
  name: 'Ledger',
  kind: 'researcher',
  status: 'enabled',
  modelId: 'gpt-test',
  skillIds: [],
  profiles: [],
  defaultProfileId: null,
  capabilities: [{ id: 'tables', label: 'Tables', description: 'Organize numbers' }],
  sandboxSummary: null,
  health: { status: 'ready', message: 'Healthy', checkedAt: TIMESTAMP_NEW },
};

const AGENT_WORKING = {
  id: 'agent_scout',
  name: 'Scout',
  kind: 'researcher',
  status: 'enabled',
  modelId: null,
  skillIds: [],
  profiles: [],
  defaultProfileId: null,
  capabilities: [],
  sandboxSummary: { access: 'read-only', workspaceRootRefs: [], summary: 'Read-only sandbox' },
  health: { status: 'running', message: 'Summarizing interviews', checkedAt: TIMESTAMP_NEW },
};

const AGENT_CODEX = {
  id: 'agent_codex',
  name: 'Codex Agent',
  kind: null,
  status: 'enabled',
  modelId: null,
  skillIds: [],
  profiles: [],
  defaultProfileId: null,
  capabilities: [],
  sandboxSummary: null,
  health: { status: 'unknown', message: null, checkedAt: null },
};

const AGENT_DETAIL = {
  ...AGENT_READY,
  modelId: 'gpt-authoritative',
  health: { status: 'ready', message: 'Authoritative health', checkedAt: TIMESTAMP_NEW },
};

/** Builds one Worker row matching WorkspaceWorkersResponseSchema. */
function workspaceWorker(overrides: Record<string, unknown> = {}) {
  return {
    threadId: 'th_00000000-0000-7511-9db5-ba3f596149a8',
    threadTitle: 'Implement inventory',
    agentId: 'agent_ledger',
    agentName: 'Ledger',
    participantState: 'claimed',
    turnOccupied: true,
    recordUpdatedAt: TIMESTAMP_NEW,
    work: {
      kind: 'goal',
      turnId: 'tu_00000000-0000-721e-b9c7-66142de81c58',
      goalId: 'goal_worker',
      taskId: 'task_worker',
    },
    packageDetails: {
      kind: 'available',
      preferredLogicalModelId: 'openai/gpt-preferred',
      mcpServers: [
        {
          id: 'github',
          allowedTools: ['list_issues'],
        },
      ],
      filesystem: { default: 'deny', enforcement: 'openshell', ruleCount: 1 },
      network: { default: 'deny', enforcement: 'openshell', ruleCount: 0 },
      process: null,
    },
    lastUsedModel: {
      kind: 'available',
      modelId: 'openai/gpt-last-used',
      recordedAt: TIMESTAMP_NEW,
    },
    ...overrides,
  };
}

const KNOWLEDGE_LIST_PAGE = knowledgeNotebookPageFixture({
  id: 'mem1',
  title: 'Write in English; keep answers concise',
  body: 'Prefer short replies.',
  workspaceId: WORKSPACE_A.id,
  timestamp: TIMESTAMP_OLD,
  contentDigest: `sha256:${'e'.repeat(64)}`,
});

const KNOWLEDGE_ENTRY = {
  ...KNOWLEDGE_LIST_PAGE,
  content: KNOWLEDGE_LIST_PAGE.body,
};

const UPDATED_KNOWLEDGE_LIST_PAGE = knowledgeNotebookPageWithEdits(KNOWLEDGE_LIST_PAGE, {
  title: 'Server-confirmed concise writing',
  body: 'Use the canonical server wording.',
});

const UPDATED_KNOWLEDGE_ENTRY = {
  ...UPDATED_KNOWLEDGE_LIST_PAGE,
  content: UPDATED_KNOWLEDGE_LIST_PAGE.body!,
};

const KNOWLEDGE_LIST_PAGE_B = knowledgeNotebookPageFixture({
  id: 'mem_b',
  title: 'Workspace B preference',
  body: 'B must keep its own knowledge bytes.',
  workspaceId: WORKSPACE_B.id,
  timestamp: TIMESTAMP_OLD,
});

const KNOWLEDGE_ENTRY_B = {
  ...KNOWLEDGE_LIST_PAGE_B,
  content: KNOWLEDGE_LIST_PAGE_B.body,
};

const KNOWLEDGE_SOURCE = {
  id: 'ks_00000000-0000-7bd1-af16-9b85c4b6b792',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  kind: 'transcript',
  title: 'Customer interview Q3',
  uri: null,
  contentDigest: `sha256:${'a'.repeat(64)}`,
  originatingThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  originatingTurnId: 't1',
  originatingFileId: 'file1',
  capturedAt: TIMESTAMP_OLD,
  createdAt: TIMESTAMP_OLD,
  updatedAt: TIMESTAMP_OLD,
};

const KNOWLEDGE_DIGEST = KNOWLEDGE_SOURCE.contentDigest;
const KNOWLEDGE_PAGE_DIGEST = `sha256:${'b'.repeat(64)}`;
const RETRIEVAL_REQUEST_DIGEST = `sha256:${'c'.repeat(64)}`;
const RETRIEVAL_QUERY = 'weekly updates';
const MANAGER_QUESTION = 'How long should weekly updates be?';

const REGISTER_SOURCE_INPUT = {
  kind: 'code',
  title: 'Q3 interview transcript',
  content: 'Customers asked for shorter weekly updates.',
} as const;
const NEXT_REGISTER_SOURCE_INPUT = {
  kind: 'document',
  title: 'Follow-up brief',
  content: 'Later notes ask for a one-page weekly digest.',
} as const;
const WORKSPACE_B_SOURCE_DRAFT = {
  title: 'Workspace B source draft',
  content: 'Workspace B source bytes that must survive A settlement.',
} as const;
const SOURCE_KIND_OPTION = 'Code';
const NEXT_SOURCE_KIND_OPTION = 'Document';

const REGISTERED_SOURCE = {
  ...KNOWLEDGE_SOURCE,
  id: 'ks_00000000-0000-7d81-9fe3-dccb95a48d4c',
  kind: REGISTER_SOURCE_INPUT.kind,
  title: REGISTER_SOURCE_INPUT.title,
  updatedAt: TIMESTAMP_NEW,
};

const SOURCE_DERIVED_REPRESENTATION = {
  id: 'ks_00000000-0000-7bd1-af16-9b85c4b6b792:text',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  sourceId: KNOWLEDGE_SOURCE.id,
  kind: 'text',
  path: 'sources/derived/ks_00000000-0000-7bd1-af16-9b85c4b6b792/text.json',
  materialPath: 'sources/materials/ks_00000000-0000-7bd1-af16-9b85c4b6b792/content.txt',
  contentDigest: KNOWLEDGE_DIGEST,
  sourceContentDigest: KNOWLEDGE_DIGEST,
  createdAt: TIMESTAMP_OLD,
};

/** Builds one schema-valid KnowledgeIndexes response owned by the named Workspace. */
function knowledgeIndexesFor(
  workspaceId: string,
  options: {
    rebuiltAt?: string;
    edges?: Array<{ fromId: string; target: string; toId: string; resolved: boolean }>;
    records?: Array<{
      conceptId: string;
      path: string;
      title?: string;
      conformance: 'scope-schema-valid';
      active: boolean;
      indexed: boolean;
      errors: unknown[];
    }>;
    references?: Array<{
      conceptId: string;
      path: string;
      reference: string;
      kind: 'registered-source';
      targetId: string;
      resolved: boolean;
    }>;
  } = {}
) {
  const rebuiltAt = options.rebuiltAt ?? TIMESTAMP_OLD;
  return KnowledgeDerivedIndexesResponseSchema.parse({
    linkGraph: {
      schemaVersion: 1,
      workspaceId,
      rebuiltAt,
      edges: options.edges ?? [],
    },
    validation: {
      schemaVersion: 1,
      workspaceId,
      rebuiltAt,
      records: options.records ?? [],
    },
    sourceReferences: {
      schemaVersion: 1,
      workspaceId,
      rebuiltAt,
      references: options.references ?? [],
    },
  });
}

const EMPTY_KNOWLEDGE_INDEXES = knowledgeIndexesFor(WORKSPACE_A.id);

const KNOWLEDGE_INDEXES = knowledgeIndexesFor(WORKSPACE_A.id, {
  rebuiltAt: TIMESTAMP_NEW,
  edges: [{ fromId: 'weekly-updates', target: '/mem1.md', toId: 'mem1', resolved: true }],
  records: [
    {
      conceptId: KNOWLEDGE_ENTRY.id,
      path: 'knowledge/pages/mem1.md',
      title: KNOWLEDGE_ENTRY.title,
      conformance: 'scope-schema-valid',
      active: true,
      indexed: true,
      errors: [],
    },
  ],
  references: [
    {
      conceptId: KNOWLEDGE_ENTRY.id,
      path: 'knowledge/pages/mem1.md',
      reference: 'source:ks_00000000-0000-7bd1-af16-9b85c4b6b792',
      kind: 'registered-source',
      targetId: KNOWLEDGE_SOURCE.id,
      resolved: true,
    },
  ],
});

const KNOWLEDGE_RETRIEVAL = {
  queryContext: {
    serverId: 'srv_local',
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
  },
  sourceScope: workspaceKnowledgePageScope(WORKSPACE_A.id),
  notebookRevision: null,
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  caller: 'app-api',
  requestDigest: RETRIEVAL_REQUEST_DIGEST,
  retrievalParameters: {
    limit: 5,
    pinnedReferences: [],
    states: ['active'],
    sourceScope: 'workspace',
  },
  createdAt: TIMESTAMP_NEW,
  selected: [
    {
      reference: {
        scopeId: workspaceKnowledgePageScope(WORKSPACE_A.id),
        objectId: KNOWLEDGE_ENTRY.id,
      },
      revision: KNOWLEDGE_PAGE_DIGEST,
      contentDigest: KNOWLEDGE_PAGE_DIGEST,
      score: 4,
      sourceReferences: ['source:ks_00000000-0000-7bd1-af16-9b85c4b6b792'],
    },
  ],
  excluded: [
    {
      reference: {
        scopeId: workspaceKnowledgePageScope(WORKSPACE_A.id),
        objectId: 'old-plan',
      },
      revision: null,
      contentDigest: null,
      sourceReferences: [],
      reason: 'sensitive_content',
    },
  ],
};

const KNOWLEDGE_CONTEXT = {
  operationId: 'km_context',
  operation: 'prepare-context-material',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  caller: 'app-api',
  outcome: 'prepared',
  selected: KNOWLEDGE_RETRIEVAL.selected,
  excluded: KNOWLEDGE_RETRIEVAL.excluded,
};

const KNOWLEDGE_ANSWER = {
  operationId: 'km_answer',
  operation: 'answer',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  caller: 'app-api',
  query: MANAGER_QUESTION,
  outcome: 'answered',
  answer: 'Keep weekly updates to one screen.',
  citations: [
    {
      reference: {
        scopeId: workspaceKnowledgePageScope(WORKSPACE_A.id),
        objectId: KNOWLEDGE_ENTRY.id,
      },
      revision: 'workspace-notebook-revision-fixture',
      contentDigest: KNOWLEDGE_ENTRY.contentDigest,
      observedAt: TIMESTAMP_OLD,
      sourceCitations: [],
      kind: 'preference',
      title: KNOWLEDGE_ENTRY.title,
      excerpt: KNOWLEDGE_ENTRY.content,
    },
  ],
  confidence: 0.75,
  uncertainty: null,
};

const KNOWLEDGE_REPAIR = {
  id: 'repair_duplicate_title_weekly_updates',
  kind: 'duplicate-title',
  title: 'Duplicate title: Weekly updates',
  detail: '2 knowledge entries share the same normalized title.',
  ['affectedKnowledge' + 'EntryIds']: ['mem1', 'mem2'],
  autoApplicable: false,
  reviewRequired: true,
};

const KNOWLEDGE_REPAIRS = {
  operationId: 'km_repair',
  operation: 'suggest-repair',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  caller: 'app-api',
  outcome: 'suggested',
  suggestions: [KNOWLEDGE_REPAIR],
};

const KNOWLEDGE_HEALTH = {
  operationId: 'km_health',
  operation: 'health-check',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  caller: 'app-api',
  outcome: 'needs-attention',
  summary: 'Knowledge Manager found 1 repair suggestion.',
  checks: [
    {
      code: 'knowledge-present',
      status: 'pass',
      detail: '1 knowledge entry is available.',
    },
    {
      code: 'repair-suggestions',
      status: 'warn',
      detail: '1 review-required repair suggestion was found.',
    },
  ],
  repairSuggestions: [KNOWLEDGE_REPAIR],
};

const KNOWLEDGE_PROPOSAL_ROW = {
  id: 'non-authoritative-wrapper-id',
  kind: 'knowledge_review',
  workspaceId: 'ws_00000000-0000-7373-8a71-f00a4c2752a1',
  title: 'Review knowledge proposal for writing/weekly-updates',
  summary: 'Keep weekly updates concise and source-linked.',
  severity: 'needs_input',
  createdAt: TIMESTAMP_OLD,
  recommendedAction: 'Accept, reject, or defer the knowledge proposal.',
  source: {
    type: 'knowledge',
    ownerScope: {
      kind: 'workspace',
      workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    },
    knowledgeProposalId: 'kp_exact',
    versionNumber: 1,
    baseRevision: 'saved-base-commit',
    candidateRevision: 'saved-candidate-commit',
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    status: 'pending',
  },
  actions: [
    { kind: 'accept_knowledge', label: 'Accept', method: 'POST' },
    { kind: 'reject_knowledge', label: 'Reject', method: 'POST' },
    { kind: 'defer', label: 'Defer', method: 'POST' },
  ],
};

const KNOWLEDGE_PROPOSAL_ROW_B = {
  ...KNOWLEDGE_PROPOSAL_ROW,
  id: 'proposal-b',
  title: 'Review knowledge proposal for workspace B',
  source: {
    ...KNOWLEDGE_PROPOSAL_ROW.source,
    ownerScope: {
      kind: 'workspace',
      workspaceId: WORKSPACE_B.id,
    },
    knowledgeProposalId: 'kp_b',
    workspaceId: WORKSPACE_B.id,
  },
};

const NON_KNOWLEDGE_PROPOSAL_DECOY = {
  ...KNOWLEDGE_PROPOSAL_ROW,
  id: 'non-knowledge-decoy',
  title: 'Non-knowledge proposal decoy',
  source: APPROVAL_ROW.source,
};

/** Inspect the exact candidate before a test submits its human acceptance. */
async function inspectKnowledgeProposal(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Inspect changes' }));
  await user.click(await screen.findByRole('button', { name: 'Read writing/weekly-updates.md' }));
  await user.click(
    await screen.findByRole('button', { name: 'Mark writing/weekly-updates.md inspected' })
  );
  await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled());
}

type MethodOverrides = Partial<Record<string, unknown>>;

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(
  overrides: { operations?: MethodOverrides; core?: MethodOverrides; app?: MethodOverrides } = {}
): CoreClient {
  return {
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...overrides.core,
    },
    app: { ...overrides.app },
    artifactFiles: {
      browserDownloadUrl: () => '/artifact-download',
    },
    operations: {
      'worker.list': vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({
          workspaceId,
          items: [],
        })),
      'agent.list': vi.fn().mockResolvedValue({ items: [] }),
      'agent.read': vi.fn().mockResolvedValue(AGENT_READY),
      'agent.health-refresh': vi.fn().mockResolvedValue({ items: [] }),
      'catalog.read': vi
        .fn()
        .mockResolvedValue({ revision: 1, candidates: [], skills: [], mcp: [], plugins: [] }),
      'catalog.skill-import': vi.fn(),
      'catalog.skill-pin': vi.fn(),
      'catalog.skill-candidate-submit': vi.fn(),
      'catalog.skill-candidate-decide': vi.fn(),
      'catalog.skill-select': vi.fn(),
      'catalog.mcp-create': vi.fn(),
      'catalog.mcp-select': vi.fn(),
      'catalog.mcp-binding': vi.fn(),
      'catalog.plugin-import': vi.fn(),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.create': vi.fn().mockResolvedValue({
        id: 'ws_00000000-0000-7d43-b70e-4865c8f2a794',
        name: 'New workspace',
        kind: 'general',
        status: 'active',
        counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
        createdAt: TIMESTAMP_NEW,
        updatedAt: TIMESTAMP_NEW,
      }),
      'workspace.dashboard': vi.fn().mockResolvedValue({
        workspace: { id: WORKSPACE_A.id, name: WORKSPACE_A.name },
        counts: {
          threadCount: 2,
          artifactCount: 0,
          knowledgeEntryCount: 0,
          providerCount: 1,
        },
        defaultContext: { agentId: null },
        agentHealth: [],
        recentThreads: [],
        activeWork: [
          {
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            title: 'Competitive pricing report',
            status: 'running',
            mode: 'goal',
            agentId: 'agent_scout',
            summary: '4 of 6 steps moving',
            updatedAt: TIMESTAMP_NEW,
          },
        ],
        recentCompletions: [],
        attentionNeeded: [],
      }),
      'approval.respond': vi.fn().mockResolvedValue({}),
      'pending-request.withdraw': vi.fn().mockResolvedValue({}),
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'artifact.review.decide': vi.fn().mockResolvedValue({}),
      'knowledge.notebook.list': vi.fn().mockResolvedValue({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [],
      }),
      'knowledge.proposal.read': vi
        .fn()
        .mockImplementation(async ({ proposalId, path }: { proposalId: string; path?: string }) => {
          const source =
            proposalId === KNOWLEDGE_PROPOSAL_ROW_B.source.knowledgeProposalId
              ? KNOWLEDGE_PROPOSAL_ROW_B.source
              : KNOWLEDGE_PROPOSAL_ROW.source;
          return {
            proposalId,
            versionNumber: source.versionNumber,
            kind: 'edit' as const,
            baseRevision: source.baseRevision,
            candidateRevision: source.candidateRevision,
            paths: ['writing/weekly-updates.md'],
            ...(path
              ? { path, before: 'Earlier note.', after: 'Reviewed note.', nextOffset: null }
              : {}),
          };
        }),
      'knowledge.notebook.create': vi.fn().mockResolvedValue({
        outcome: 'published',
        ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        baseRevision: 'notebook-fixture-revision',
        notebookRevision: 'notebook-fixture-revision-next',
        changedPageIds: [KNOWLEDGE_LIST_PAGE.id],
        receiptRef: {
          operation: 'knowledge.notebook.create',
          requestId: 'req_fixture',
          ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        },
      }),
      'knowledge.notebook.update': vi.fn().mockResolvedValue({
        outcome: 'published',
        ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        baseRevision: 'notebook-fixture-revision',
        notebookRevision: 'notebook-fixture-revision-next',
        changedPageIds: [KNOWLEDGE_LIST_PAGE.id],
        receiptRef: {
          operation: 'knowledge.notebook.update',
          requestId: 'req_fixture',
          ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        },
      }),
      'knowledge.notebook.delete': vi.fn().mockResolvedValue({
        outcome: 'published',
        ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        baseRevision: 'notebook-fixture-revision',
        notebookRevision: 'notebook-fixture-revision-next',
        changedPageIds: [KNOWLEDGE_LIST_PAGE.id],
        receiptRef: {
          operation: 'knowledge.notebook.delete',
          requestId: 'req_fixture',
          ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
        },
      }),
      'knowledge.source.list': vi.fn().mockResolvedValue({ items: [] }),
      'knowledge.indexes': vi.fn().mockResolvedValue(EMPTY_KNOWLEDGE_INDEXES),
      'knowledge.source.register': vi.fn(),
      'knowledge.source.read': vi.fn(),
      'knowledge.retrieval': vi.fn(),
      'knowledge.context.prepare': vi.fn(),
      'knowledge.answer': vi.fn(),
      'knowledge.proposal.draft': vi.fn(),
      'knowledge.repair.suggest': vi.fn(),
      'knowledge.health.check': vi.fn(),
      'knowledge.proposal.reverse': vi.fn(),
      'knowledge.proposal.decide': vi.fn().mockResolvedValue({}),
      ...overrides.core,
      ...overrides.app,
      'workspace.resources': vi.fn().mockImplementation(async () => {
        const listAgents = overrides.operations?.['agent.list'] as
          | CoreClient['operations']['agent.list']
          | undefined;
        const listed = overrides.operations?.['agent.list']
          ? await listAgents?.({})
          : { items: [] };
        return {
          knowledge: [],
          skills: [],
          agents: listed && typeof listed === 'object' && 'items' in listed ? listed.items : [],
          models: [],
        };
      }),
      'thread.item-body': vi.fn(async ({ workspaceId, threadId, turnId, itemId }) => ({
        workspaceId,
        threadId,
        turnId,
        item: {
          id: itemId,
          owner: { kind: 'workspace', workspaceId },
          threadId,
          turnId,
          type: 'approval-request',
          status: 'completed',
          title: 'Access request',
          kind: 'permission',
          createdAt: TIMESTAMP_OLD,
          approvalRequestId:
            itemId === READ_ONLY_ITEM ? 'ap_disabled' : itemId === SECOND_ITEM ? 'ap2' : 'ap1',
        },
      })),
      'thread.dashboard': vi.fn().mockResolvedValue({
        now: {
          turnId: null,
          status: 'idle',
          step: null,
          lastEventAt: null,
          stepsReportedLive: null,
        },
        turns: [],
        pendingRequests: ['ap1', 'ap2', 'ap_disabled'].map((requestId) => ({
          requestId,
          state: 'pending',
          canRespond: true,
          approvalEffect: {
            status: 'available',
            summary: 'Summary: One effect',
            detail: '{"effect":"complete"}',
          },
        })),
      }),
      ...overrides.operations,
      'workspace.list':
        overrides.operations?.['workspace.list'] ??
        vi.fn().mockResolvedValue({
          items: [WORKSPACE_A].map((workspace) => ({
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

/** Opens Maintain. Sources, Retrieval, and Manager sit inside that collapsed disclosure. */
function openKnowledgeMaintain() {
  const maintain = screen.getByRole('button', { name: 'Maintain' });
  if (maintain.getAttribute('aria-expanded') === 'false') {
    fireEvent.click(maintain);
  }
}

/** Returns one labelled Knowledge product panel on the existing /knowledge surface. */
function knowledgePanel(name: 'Sources' | 'Retrieval' | 'Manager') {
  openKnowledgeMaintain();
  return screen.getByRole('region', { name });
}

/** Stops queued input after a test timeout before it can reach the next test's focused field. */
function setupKnowledgeUser(signal: AbortSignal) {
  return userEvent.setup({ advanceTimers: () => signal.throwIfAborted() });
}

/** Pastes Knowledge drafts into focused fields; these journeys assert values, not keystrokes. */
async function fillKnowledgeFields(
  user: ReturnType<typeof userEvent.setup>,
  region: HTMLElement,
  fields: ReadonlyArray<readonly [string, string]>
) {
  for (const [name, value] of fields) {
    const field = within(region).getByRole('textbox', { name });
    await user.clear(field);
    await user.paste(value);
  }
}

/** Selects one listed option from an accessible combobox or listbox trigger. */
async function selectListedOption(
  user: ReturnType<typeof userEvent.setup>,
  region: HTMLElement,
  name: string,
  option: string
) {
  const accessibleName = new RegExp(`${name}$`, 'i');
  const trigger =
    within(region)
      .queryAllByRole('button', { name: accessibleName })
      .find((button) => button.getAttribute('aria-haspopup') === 'listbox') ??
    within(region).getByRole('combobox', { name: accessibleName });
  await user.click(trigger);
  await user.click(
    within(await screen.findByRole('listbox')).getByRole('option', { name: option })
  );
}

/** Builds a private 403 that the product UI must not echo. */
function accessDenied(message: string) {
  return new ApiCallError(403, message, { code: 'workspace_access_denied' });
}

/** Builds a private 500 that the product UI must not echo. */
function operationFailed(message: string) {
  return new ApiCallError(500, message, { code: 'failed' });
}

/** Retries one scoped panel alert and proves it stays free of private server text. */
async function retryScopedAlert(
  user: ReturnType<typeof userEvent.setup>,
  region: HTMLElement,
  message: RegExp,
  privateText: string
) {
  const alert = await within(region).findByRole('alert');
  expect(alert).toHaveTextContent(message);
  expect(alert).not.toHaveTextContent(privateText);
  const retry = within(alert).getByRole('button', { name: /try again/i });
  expect(retry).toBeEnabled();
  await user.click(retry);
  return alert;
}

/** Reads the caller-supplied requestId from one mutating Core client call. */
function requestIdFromCall(call: unknown[] | undefined): string | undefined {
  for (const arg of call ?? []) {
    if (arg && typeof arg === 'object' && 'requestId' in arg) {
      const requestId = (arg as { requestId: unknown }).requestId;
      if (typeof requestId === 'string') return requestId;
    }
  }
  return undefined;
}

/** Proves a scoped panel alert cleared and, when projected, its authoritative value is visible. */
async function proveScopedRetrySettled(region: HTMLElement, result: string | null, echo?: string) {
  await waitFor(() => expect(within(region).queryByRole('alert')).not.toBeInTheDocument());
  if (result !== null) {
    expect(
      await within(region).findByText(result, { selector: ':not(option)' })
    ).toBeInTheDocument();
  }
  if (echo) expect(screen.queryByText(echo)).not.toBeInTheDocument();
}

const KNOWLEDGE_DRAFT_WRITES = [
  { panel: 'Sources' as const, action: 'Register source' },
  { panel: 'Retrieval' as const, action: 'Retrieve' },
  { panel: 'Retrieval' as const, action: 'Prepare context' },
  { panel: 'Manager' as const, action: 'Answer' },
] as const;

/** Counts Core client calls issued for one Workspace identity. */
function callsOn(
  method: { mock: { calls: Array<Array<{ workspaceId: string }>> } },
  workspaceId: string
) {
  return method.mock.calls.filter(
    (call) =>
      (typeof call[0] === 'object' && call[0] !== null && 'workspaceId' in call[0]
        ? call[0].workspaceId
        : call[0]) === workspaceId
  );
}

type KnowledgeAuthorityMode = 'switch' | 'remount';

/** Labels and payloads for one Knowledge authority generation on one Workspace. */
function knowledgeAuthorityCatalog(
  workspaceId: string,
  generation: number,
  mode: KnowledgeAuthorityMode
) {
  const later =
    mode === 'remount' ? { source: 'Source after remount' } : { source: 'Source A reread' };
  const current =
    workspaceId === WORKSPACE_B.id
      ? { source: 'Source B' }
      : generation === 0
        ? { source: KNOWLEDGE_SOURCE.title }
        : later;
  return {
    current,
    sources: {
      items: [
        {
          ...KNOWLEDGE_SOURCE,
          workspaceId,
          id: `ks_${workspaceId}_${generation}`,
          title: current.source,
        },
      ],
    },
    indexes: knowledgeIndexesFor(workspaceId),
  };
}

/** Installs generation-aware Knowledge catalog reads for revisit and remount. */
function knowledgeAuthorityReads(mode: KnowledgeAuthorityMode) {
  const generation = { current: 0 };
  const catalog = (workspaceId: string) =>
    knowledgeAuthorityCatalog(workspaceId, generation.current, mode);
  return {
    generation,
    catalog,
    listKnowledgeSources: vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve(catalog(workspaceId).sources)
      ),
    readKnowledgeIndexes: vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve(catalog(workspaceId).indexes)
      ),
  };
}

/** Proves one Knowledge panel draft and selection were reset after authority settlement. */
function expectKnowledgeDraftCleared(
  panel: HTMLElement,
  fields: ReadonlyArray<readonly [string, string]>,
  selects: ReadonlyArray<{ name: string }> = []
) {
  for (const [name, value] of fields) {
    expect(within(panel).getByRole('textbox', { name })).toHaveValue(value);
  }
  for (const select of selects) {
    const trigger = within(panel)
      .getAllByRole('button', { name: new RegExp(`${select.name}$`, 'i') })
      .find((button) => button.getAttribute('aria-haspopup') === 'listbox');
    expect(trigger).toBeDefined();
    expect(trigger).toHaveTextContent('Select…');
  }
}

/** Fills every Knowledge panel draft that can remain submit-capable across Workspaces. */
async function fillKnowledgeWorkspaceDrafts(user: ReturnType<typeof userEvent.setup>) {
  const sources = knowledgePanel('Sources');
  await selectListedOption(user, sources, 'Source kind', SOURCE_KIND_OPTION);
  await fillKnowledgeFields(user, sources, [
    ['Source title', REGISTER_SOURCE_INPUT.title],
    ['Source content', REGISTER_SOURCE_INPUT.content],
  ]);
  await fillKnowledgeFields(user, knowledgePanel('Retrieval'), [['Query', RETRIEVAL_QUERY]]);
  await fillKnowledgeFields(user, knowledgePanel('Manager'), [['Question', MANAGER_QUESTION]]);
}

/** Enters the Workspace B Sources draft used to prove A settlement does not clear B. */
async function fillWorkspaceBSourceDraft(user: ReturnType<typeof userEvent.setup>) {
  const sources = knowledgePanel('Sources');
  await selectListedOption(user, sources, 'Source kind', SOURCE_KIND_OPTION);
  await fillKnowledgeFields(user, sources, [
    ['Source title', WORKSPACE_B_SOURCE_DRAFT.title],
    ['Source content', WORKSPACE_B_SOURCE_DRAFT.content],
  ]);
}

/** Proves the Workspace B Sources draft survived an in-flight Workspace A settlement. */
function expectWorkspaceBSourceDraftRetained() {
  expect(
    within(knowledgePanel('Sources')).getByRole('textbox', { name: 'Source title' })
  ).toHaveValue(WORKSPACE_B_SOURCE_DRAFT.title);
  expect(
    within(knowledgePanel('Sources')).getByRole('textbox', { name: 'Source content' })
  ).toHaveValue(WORKSPACE_B_SOURCE_DRAFT.content);
  expect(
    within(knowledgePanel('Sources')).getByRole('button', { name: /Source kind$/i })
  ).toHaveTextContent(SOURCE_KIND_OPTION);
}

/** Clicks a remaining retry if enabled and proves the write never retargeted to another Workspace. */
async function proveWriteDoesNotRetarget(
  user: ReturnType<typeof userEvent.setup>,
  method: { mock: { calls: Array<Array<{ workspaceId: string }>> } },
  workspaceId: string
) {
  const retry = screen.queryByRole('button', { name: /try again/i });
  if (
    retry &&
    !(retry as HTMLButtonElement).disabled &&
    retry.getAttribute('aria-disabled') !== 'true'
  ) {
    await user.click(retry);
  }
  expect(method.mock.calls.every((call) => call[0]?.workspaceId === workspaceId)).toBe(true);
}

/** Viewer-authorized conversation activity used by Needs you ongoing work. */
function overviewConversation(input: {
  id: string;
  name: string;
  preview: string;
  activity: 'chat' | 'task' | 'goal' | 'unknown';
  state: 'working' | 'needs-you' | 'idle';
}) {
  return {
    thread: {
      id: input.id,
      owner: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
      name: input.name,
      preview: input.preview,
      status: 'active' as const,
      entryPath: 'conversation' as const,
      visibility: 'workspace' as const,
      createdAt: TIMESTAMP_OLD,
      updatedAt: TIMESTAMP_NEW,
    },
    activity: input.activity,
    state: input.state,
    lastActivityAt: TIMESTAMP_NEW,
  };
}

function mountApp(path: string, client: CoreClient, options?: { strict?: boolean }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const mounted = renderForm(options?.strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { queryClient, mounted };
}
function renderApp(...args: Parameters<typeof mountApp>) {
  return mountApp(...args).queryClient;
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

async function inspectApproval(title = 'Scout asks to sign in to the vendor portal') {
  const heading = await screen.findByRole('heading', { name: title });
  const row = heading.closest('[class*="border-b"]') as HTMLElement;
  await userEvent.click(within(row).getByRole('button', { name: 'View request' }));
}
async function grantApproval(user: ReturnType<typeof userEvent.setup>) {
  await inspectApproval();
  await user.click(await screen.findByRole('button', { name: 'Approve' }));
  await user.click(await screen.findByRole('button', { name: 'Confirm approval' }));
}

describe('Needs you (board 07)', () => {
  it('shows a loading skeleton while Needs-you rows load', async () => {
    const client = makeClient({
      operations: { 'attention.list': vi.fn().mockReturnValue(new Promise(() => {})) },
    });
    renderApp('/needs-you', client);
    await waitFor(() => expect(screen.getAllByLabelText('Loading').length).toBeGreaterThan(0));
  });

  it('shows the empty "caught up" state when nothing needs you', async () => {
    renderApp('/needs-you', makeClient());
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
    expect(screen.queryByText('Competitive pricing report')).not.toBeInTheDocument();
    expect(screen.queryByText('4 of 6 steps moving')).not.toBeInTheDocument();
    expect(screen.queryByText('In progress')).not.toBeInTheDocument();
  });

  it('waits for complete exact detail before enabling an attention grant', async () => {
    const detail = deferred<unknown>();
    const effectDetail = JSON.stringify({
      operation: 'goal.change.propose',
      goalId: 'goal_report',
      intentRevision: 1,
      summary: 'Update the report',
      operations: [
        {
          op: 'card.edit',
          cardId: 'report',
          expectedRevision: 4,
          description: 'Check the market report',
        },
      ],
      affectedCardRevisions: [{ cardId: 'report', revision: 4 }],
      proposalDigest: `sha256:${'a'.repeat(64)}`,
    });
    const client = makeClient({
      operations: {
        'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }),
        'thread.dashboard': vi.fn().mockReturnValue(detail.promise),
      },
    });
    renderApp('/needs-you', client);
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await inspectApproval();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    await act(async () =>
      detail.resolve({
        pendingRequests: [
          {
            requestId: 'ap1',
            state: 'pending',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: One effect',
              detail: effectDetail,
            },
          },
        ],
      })
    );
    const preview = await screen.findByRole('region', { name: 'Complete exact effect' });
    expect(screen.queryByText(/This approval includes a scoped grant/)).not.toBeInTheDocument();
    const fieldValue = (label: string) => {
      const term = [...preview.querySelectorAll('dt')].find((node) => node.textContent === label);
      expect(term, `missing field ${label}`).toBeTruthy();
      const definition = term?.nextElementSibling;
      expect(definition?.tagName).toBe('DD');
      return definition as HTMLElement;
    };
    expect(fieldValue('operations')).toHaveTextContent('1 item');
    expect(fieldValue('description')).toHaveTextContent('Check the market report');
    expect(fieldValue('expectedRevision')).toHaveTextContent('4');
    expect(fieldValue('proposalDigest')).toHaveTextContent(`sha256:${'a'.repeat(64)}`);
    expect(screen.queryByText(effectDetail)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('withholds an over-cap exact effect and disables inline approval on Needs-you', async () => {
    const large = 'x'.repeat(1_000_001);
    const client = makeClient({
      operations: {
        'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }),
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              state: 'pending',
              canRespond: true,
              approvalEffect: { status: 'available', summary: 'Summary', detail: large },
            },
          ],
        }),
      },
    });
    renderApp('/needs-you', client);
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await inspectApproval();
    await screen.findByText(/exceeds the display limit/);
    expect(screen.queryByText(large)).not.toBeInTheDocument();
    expect(screen.getByText(/Exact effect unavailable. Approval stays off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(await screen.findByRole('button', { name: 'Deny' })).toBeEnabled();
  });

  it('keeps authorized denial available when attention detail is unavailable', async () => {
    const client = makeClient({
      operations: {
        'attention.list': vi.fn().mockResolvedValue({
          items: [
            {
              ...APPROVAL_ROW,
              actions: [
                ...APPROVAL_ROW.actions,
                {
                  kind: 'withdraw_request',
                  label: 'Withdraw',
                  method: 'POST',
                  href: operationHttpPath('pending-request.withdraw'),
                },
              ],
            },
          ],
        }),

        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              state: 'pending',
              canRespond: true,
              approvalEffect: {
                status: 'unavailable',
                reason: 'Complete detail cannot be loaded.',
              },
            },
          ],
        }),
      },
    });
    renderApp('/needs-you', client);
    await inspectApproval();
    expect(await screen.findByText('Complete detail cannot be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(await screen.findByRole('button', { name: 'Deny' })).toBeEnabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(client.operations['pending-request.withdraw']).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingRequestId: 'ap1',
        ...{
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        },
      })
    );
  });

  it.each(['resolved', 'inspect-only', 'read-only'])(
    'keeps attention approval controls closed for %s authority/state',
    async (state) => {
      const client = makeClient({
        operations: {
          'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }),

          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                state: state === 'read-only' ? 'pending' : state,
                canRespond: state !== 'read-only',
                approvalEffect: { status: 'available', summary: 'Summary', detail: '{}' },
              },
            ],
          }),
        },
      });
      renderApp('/needs-you', client);
      expect(
        await screen.findByText('Scout asks to sign in to the vendor portal')
      ).toBeInTheDocument();
      await inspectApproval();
      expect(await screen.findByText(/No fields\./)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    }
  );

  it('renders Needs-you rows longest-waiting first and decides approvals inline', async () => {
    const user = userEvent.setup();
    const respondApproval = vi.fn().mockResolvedValue({});
    const listHumanAttention = vi.fn().mockResolvedValue({
      items: [OPEN_ONLY_ROW, APPROVAL_ROW],
    });
    const client = makeClient({
      operations: { 'approval.respond': respondApproval, 'attention.list': listHumanAttention },

      core: {},
    });
    renderApp('/needs-you', client);

    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    expect(screen.getByText('Answer required')).toBeInTheDocument();

    const titles = screen.getAllByRole('heading', { level: 3 }).map((el) => el.textContent);
    expect(titles[0]).toBe('Scout asks to sign in to the vendor portal');
    expect(titles[1]).toBe('Answer required');

    await grantApproval(user);
    await waitFor(() =>
      expect(respondApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          approvalRequestId: 'ap1',
          ...{
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
            decision: 'granted',
            requestId: expect.any(String),
          },
        })
      )
    );
  });

  it('shows an Open link when a row cannot be decided inline', async () => {
    const client = makeClient({
      operations: { 'attention.list': vi.fn().mockResolvedValue({ items: [OPEN_ONLY_ROW] }) },
    });
    renderApp('/needs-you', client);
    expect(await screen.findByText('Answer required')).toBeInTheDocument();
    const href = screen.getByRole('link', { name: 'Open thread' }).getAttribute('href') ?? '';
    expect(
      href.startsWith(
        '/w/ws_00000000-0000-73c3-900f-8d310e4ba201/t/th_00000000-0000-7c00-b9fc-382312fdf476'
      )
    ).toBe(true);
    expect(href).toContain('attention=question%3Aq1');
    expect(anchorFromSearch(href.slice(href.indexOf('?')))).toEqual({
      kind: 'item',
      itemId: 'it_00000000-0000-785f-a82d-59daa7b54760',
    });
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it.each(['workspace_review', 'workspace_recovery'] as const)(
    'opens workspace changes for a %s row without a Thread',
    async (type) => {
      const row = {
        id: `${type}:review1`,
        kind: type,
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        title: 'Review workspace changes',
        createdAt: TIMESTAMP_OLD,
        source: {
          type,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          reviewId: 'review1',
        },
        actions: [{ kind: 'open_artifact', label: 'Open review', method: 'GET' }],
      };
      renderApp(
        '/needs-you',
        makeClient({
          operations: { 'attention.list': vi.fn().mockResolvedValue({ items: [row] }) },
        })
      );
      expect(await screen.findByText(row.title)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open workspace changes' })).toHaveAttribute(
        'href',
        '/workspace-changes?workspace=ws_00000000-0000-73c3-900f-8d310e4ba201'
      );
      expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    }
  );

  it('shows an error banner with retry when the queue fails', async () => {
    const user = userEvent.setup();
    // The screen may read the list more than once before the person asks again.
    let isRefused = true;
    const listHumanAttention = vi.fn(async () => {
      if (isRefused) throw new Error('boom');
      return { items: [] };
    });
    const client = makeClient({
      operations: { 'attention.list': listHumanAttention },
    });
    renderApp('/needs-you', client);
    expect(await screen.findByText(/Couldn't load what needs you/i)).toBeInTheDocument();
    isRefused = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
  });

  it('disables inline actions and marks counts stale when disconnected', async () => {
    const client = makeClient({
      operations: { 'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }) },

      core: { meta: vi.fn().mockRejectedValue(new Error('down')) },
    });
    renderApp('/needs-you', client);
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await inspectApproval();
    await waitFor(
      () => {
        expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      },
      { timeout: 3000 }
    );
    expect(screen.getByText(/stale/i)).toBeInTheDocument();
  });

  it('lists every ongoing Task and Goal with activity and status', async () => {
    const items = [
      overviewConversation({
        id: 'th_00000000-0000-7b19-b5bb-af56be77aa80',
        name: 'Launch research program',
        preview: 'Waiting on pricing sources',
        activity: 'goal',
        state: 'needs-you',
      }),
      ...[1, 2, 3, 4].map((index) =>
        overviewConversation({
          id: allocateEntityId('th'),
          name: `Task ${index}`,
          preview: `Current task context ${index}`,
          activity: 'task',
          state: 'working',
        })
      ),
      ...[1, 2, 3].map((index) =>
        overviewConversation({
          id: allocateEntityId('th'),
          name: `Goal ${index}`,
          preview: `Current goal context ${index}`,
          activity: 'goal',
          state: 'working',
        })
      ),
      overviewConversation({
        id: 'th_00000000-0000-7285-8e85-cb499b88558f',
        name: 'Idle chat',
        preview: 'Yesterday',
        activity: 'chat',
        state: 'idle',
      }),
    ];
    renderApp(
      '/needs-you',
      makeClient({
        operations: { 'conversation.navigation': vi.fn().mockResolvedValue({ items }) },

        app: {},
      })
    );

    expect(
      await screen.findByRole('heading', {
        name: 'Launch research program',
      })
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open goal' })[0]).toHaveAttribute(
      'href',
      '/w/ws_00000000-0000-73c3-900f-8d310e4ba201/t/th_00000000-0000-7b19-b5bb-af56be77aa80'
    );
    expect(screen.getAllByRole('link', { name: 'Open task' })[0]).toHaveAttribute(
      'href',
      `/w/ws_00000000-0000-73c3-900f-8d310e4ba201/t/${items[1]!.thread.id}`
    );
    expect(screen.getAllByText('Working').length).toBeGreaterThanOrEqual(7);
    expect(screen.getByRole('heading', { name: 'Task 4' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Goal 3' })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).getAllByText('Task · Working')).toHaveLength(4);
    expect(screen.queryByRole('heading', { name: 'Idle chat' })).not.toBeInTheDocument();
    expect(screen.queryByText('Competitive pricing report')).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(8);
  });

  it('shows queued, running, and failed work with the wait reason outside the thread', async () => {
    const runningId = allocateEntityId('th');
    const queuedId = allocateEntityId('th');
    const failedId = allocateEntityId('th');
    const items = [
      overviewConversation({
        id: runningId,
        name: 'Running task',
        preview: 'First task',
        activity: 'task',
        state: 'working',
      }),
      overviewConversation({
        id: queuedId,
        name: 'Queued task',
        preview: 'Second task',
        activity: 'task',
        state: 'working',
      }),
      overviewConversation({
        id: failedId,
        name: 'Failed task',
        preview: 'Earlier task',
        activity: 'task',
        state: 'idle',
      }),
    ];
    const dashboardFor = (threadId: string) => {
      if (threadId === runningId) {
        return {
          now: {
            turnId: 'tu_running',
            status: 'running',
            step: null,
            lastEventAt: TIMESTAMP_NEW,
            stepsReportedLive: true,
          },
          turns: [{ id: 'tu_running', status: 'running', error: null, items: [] }],
        };
      }
      if (threadId === queuedId) {
        return {
          now: {
            turnId: 'tu_queued',
            status: 'pending',
            step: null,
            lastEventAt: null,
            stepsReportedLive: null,
          },
          turns: [{ id: 'tu_queued', status: 'pending', error: null, items: [] }],
        };
      }
      return {
        now: {
          turnId: 'tu_failed',
          status: 'failed',
          step: null,
          lastEventAt: TIMESTAMP_NEW,
          stepsReportedLive: null,
        },
        turns: [
          {
            id: 'tu_failed',
            status: 'failed',
            error: {
              code: 'worker_governance_turn_failed',
              message: 'Worker reported terminal status: failed.',
              presentation: {
                class: 'work',
                summary: 'Tests failed in export_test',
                actions: [],
              },
            },
            items: [],
          },
        ],
      };
    };
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': vi.fn().mockResolvedValue({ items }),
          'thread.dashboard': vi
            .fn()
            .mockImplementation(async ({ threadId }: { threadId: string }) =>
              dashboardFor(threadId)
            ),
        },
      })
    );

    await screen.findByText('Task · Running');
    await screen.findByText('Task · Queued · Waiting for a free worker');
    const runningRow = (await screen.findByRole('heading', { name: 'Running task' })).closest(
      '[class*="border-b"]'
    ) as HTMLElement;
    const queuedRow = (await screen.findByRole('heading', { name: 'Queued task' })).closest(
      '[class*="border-b"]'
    ) as HTMLElement;
    const failedRow = (await screen.findByRole('heading', { name: 'Failed task' })).closest(
      '[class*="border-b"]'
    ) as HTMLElement;

    expect(within(runningRow).getByText('Task · Running')).toBeInTheDocument();
    expect(
      within(queuedRow).getByText('Task · Queued · Waiting for a free worker')
    ).toBeInTheDocument();
    expect(
      within(failedRow).getByText('Task · Failed · Tests failed in export_test')
    ).toBeInTheDocument();
  });

  it('shows all four startWait reasons, fallback/missing-since rules, end of wait, and unavailable override on OverviewScreen', async () => {
    const serverTime = '2026-11-08T12:02:30.000Z';
    const since = '2026-11-08T12:00:00.000Z';
    const cases = [
      {
        id: allocateEntityId('th'),
        name: 'Paused task',
        startWait: { reason: 'agent_work_paused', since },
        expected: 'Task · Queued · Waiting · an administrator paused agent work · 2 min',
      },
      {
        id: allocateEntityId('th'),
        name: 'No-host task',
        startWait: { reason: 'no_host_connected', since },
        expected: 'Task · Queued · Waiting · no execution host is connected · 2 min',
      },
      {
        id: allocateEntityId('th'),
        name: 'Full-host task',
        startWait: { reason: 'host_places_in_use', since },
        expected: 'Task · Queued · Waiting for a free place to run · 2 min',
      },
      {
        id: allocateEntityId('th'),
        name: 'Earlier-worker task',
        startWait: { reason: 'earlier_worker_ending', since },
        expected: 'Task · Queued · Waiting for the earlier worker to finish · 2 min',
      },
      {
        id: allocateEntityId('th'),
        name: 'Unknown-reason task',
        startWait: { reason: 'future_unmapped_reason', since },
        expected: 'Task · Queued · Waiting for a free worker',
      },
      {
        id: allocateEntityId('th'),
        name: 'Missing-since task',
        startWait: { reason: 'host_places_in_use', since: 'invalid-time' },
        expected: 'Task · Queued · Waiting for a free place to run',
      },
    ];
    const unavailableId = allocateEntityId('th');
    const items = [
      ...cases.map((entry) =>
        overviewConversation({
          id: entry.id,
          name: entry.name,
          preview: entry.name,
          activity: 'task',
          state: 'working',
        })
      ),
      overviewConversation({
        id: unavailableId,
        name: 'Unavailable task',
        preview: 'Unavailable task',
        activity: 'task',
        state: 'working',
      }),
    ];
    const byId = new Map<string, (typeof cases)[number]>(cases.map((entry) => [entry.id, entry]));
    let startedPaused = false;
    const client = makeClient({
      operations: {
        'conversation.navigation': vi.fn().mockResolvedValue({ items }),
        'thread.dashboard': vi
          .fn()
          .mockImplementation(async ({ threadId }: { threadId: string }) => {
            if (threadId === unavailableId) throw new ApiCallError(503, 'Service unavailable');
            const entry = byId.get(threadId)!;
            if (entry.name === 'Paused task' && startedPaused) {
              return {
                serverTime,
                now: {
                  turnId: `tu_${threadId}`,
                  status: 'running',
                  step: null,
                  lastEventAt: serverTime,
                  stepsReportedLive: true,
                },
                turns: [{ id: `tu_${threadId}`, status: 'running', error: null, items: [] }],
              };
            }
            return {
              serverTime,
              now: {
                turnId: `tu_${threadId}`,
                status: 'pending',
                step: null,
                lastEventAt: null,
                stepsReportedLive: null,
                startWait: entry.startWait,
              },
              turns: [{ id: `tu_${threadId}`, status: 'pending', error: null, items: [] }],
            };
          }),
      },
    });
    const rendered = renderApp('/needs-you', client);

    for (const entry of cases) {
      const row = (await screen.findByRole('heading', { name: entry.name })).closest(
        '[class*="border-b"]'
      ) as HTMLElement;
      expect(await within(row).findByText(entry.expected)).toBeInTheDocument();
    }
    const unavailableRow = (
      await screen.findByRole('heading', { name: 'Unavailable task' })
    ).closest('[class*="border-b"]') as HTMLElement;
    expect(within(unavailableRow).getByText('Task · Status unavailable')).toBeInTheDocument();
    expect(within(unavailableRow).queryByText(/Waiting/)).not.toBeInTheDocument();

    // End of wait: paused task transitions to running and drops startWait text.
    startedPaused = true;
    await act(async () => {
      await rendered.refetchQueries({ type: 'active' });
    });
    const pausedRow = (await screen.findByRole('heading', { name: 'Paused task' })).closest(
      '[class*="border-b"]'
    ) as HTMLElement;
    expect(await within(pausedRow).findByText('Task · Running')).toBeInTheDocument();
    expect(within(pausedRow).queryByText(/paused agent work/)).not.toBeInTheDocument();
  });

  it('shows ten running threads from dashboard reads without a full thread read', async () => {
    const viewerId = allocateEntityId('usr');
    const owner = { kind: 'workspace' as const, workspaceId: WORKSPACE_A.id };
    const threads = Array.from({ length: 10 }, (_, index) => {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const itemId = allocateEntityId('it');
      const needsYou = index % 3;
      const stepTitle = `Export step ${index + 1}`;
      const dashboard = ThreadDashboardResponseSchema.parse({
        viewerUserId: viewerId,
        participants: [],
        thread: ThreadSchema.parse({
          id: threadId,
          owner,
          name: `Running ${index + 1}`,
          preview: `Current step ${index + 1}`,
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: TIMESTAMP_OLD,
          updatedAt: TIMESTAMP_NEW,
        }),
        turns: [
          ProductTurnSchema.parse({
            id: turnId,
            owner,
            threadId,
            triggerActor: { kind: 'user', id: viewerId },
            items: [],
            error: null,
            configVersion: null,
            startedAt: TIMESTAMP_OLD,
            completedAt: null,
            durationMs: null,
            status: 'running',
          }),
        ],
        now: {
          turnId,
          status: 'running',
          step: {
            itemId,
            kind: 'command-execution',
            title: stepTitle,
            startedAt: TIMESTAMP_NEW,
          },
          lastEventAt: TIMESTAMP_NEW,
          stepsReportedLive: true,
        },
        artifacts: [],
        workStatus: {
          selectedAgentId: null,
          activeTurnStatus: 'running',
          pendingApprovalCount: needsYou,
          pendingQuestionCount: 0,
          latestArtifact: null,
        },
        composer: { disabled: false, defaultAgentId: null },
        itemLog: { href: '/api/app/operations/thread.timeline' },
        taskInputs: [],
        pendingRequests: [],
      });
      return { threadId, stepTitle, needsYou, dashboard };
    });
    const items = threads.map((thread, index) =>
      overviewConversation({
        id: thread.threadId,
        name: `Running ${index + 1}`,
        preview: `Current step ${index + 1}`,
        activity: 'task',
        state: 'working',
      })
    );
    const dashboard = vi.fn(async ({ threadId }: { threadId: string }) => {
      const match = threads.find((thread) => thread.threadId === threadId);
      if (!match) throw new Error(`Unexpected dashboard read for ${threadId}.`);
      return match.dashboard;
    });
    const threadItems = vi.fn();
    const threadRead = vi.fn();
    const threadTimeline = vi.fn();
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': vi.fn().mockResolvedValue({ items }),
          'thread.dashboard': dashboard,
          'thread.items': threadItems,
          'thread.read': threadRead,
          'thread.timeline': threadTimeline,
        },
      })
    );

    for (const [index, thread] of threads.entries()) {
      const countLabel = thread.needsYou === 1 ? '1 needs you' : `${thread.needsYou} need you`;
      const row = (await screen.findByRole('heading', { name: `Running ${index + 1}` })).closest(
        '[class*="border-b"]'
      ) as HTMLElement;
      expect(
        within(row).getByText(`Task · Running · ${thread.stepTitle} · ${countLabel}`, {
          exact: true,
        })
      ).toBeInTheDocument();
    }

    await waitFor(() => expect(dashboard).toHaveBeenCalledTimes(threads.length));
    const dashboardThreadIds = dashboard.mock.calls.map((call) => call[0]?.threadId);
    expect(new Set(dashboardThreadIds).size).toBe(threads.length);
    expect(threadItems).not.toHaveBeenCalled();
    expect(threadRead).not.toHaveBeenCalled();
    expect(threadTimeline).not.toHaveBeenCalled();
  });

  it('keeps a completed idle task out of in progress and lists it as finished recently', async () => {
    const threadId = allocateEntityId('th');
    const workspaceDashboard = vi.fn().mockResolvedValue({
      workspace: WORKSPACE_A,
      counts: { ...WORKSPACE_COUNTS, providerCount: 1 },
      defaultContext: { agentId: null },
      agentHealth: [],
      recentThreads: [],
      activeWork: [],
      recentCompletions: [
        {
          threadId,
          title: 'Completed task',
          turnId: 'tu_completed',
          completedAt: TIMESTAMP_NEW,
          artifactCount: 2,
          summary: 'Draft ready for review',
        },
      ],
      attentionNeeded: [],
    });
    const dashboard = vi.fn().mockResolvedValue({
      now: {
        turnId: 'tu_completed',
        status: 'completed',
        step: null,
        lastEventAt: TIMESTAMP_NEW,
        stepsReportedLive: null,
      },
      turns: [{ id: 'tu_completed', status: 'completed', error: null, items: [] }],
    });
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'workspace.dashboard': workspaceDashboard,
          'conversation.navigation': vi.fn().mockResolvedValue({
            items: [
              overviewConversation({
                id: threadId,
                name: 'Completed task',
                preview: 'Finished earlier',
                activity: 'task',
                state: 'idle',
              }),
            ],
          }),
          'thread.dashboard': dashboard,
        },
      })
    );

    await waitFor(() =>
      expect(workspaceDashboard).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id })
    );
    expect(screen.getByText('Finished recently')).toBeInTheDocument();
    const heading = await screen.findByRole('heading', { name: 'Completed task' });
    const row = heading.closest('[class*="border-b"]') as HTMLElement;
    expect(within(row).getByText(/Finished/)).toBeInTheDocument();
    expect(within(row).getByText(/2 artifacts/)).toBeInTheDocument();
    expect(within(row).getByText(/Draft ready for review/)).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'Open task' })).toHaveAttribute(
      'href',
      `/w/${WORKSPACE_A.id}/t/${threadId}`
    );
    expect(screen.queryByText('In progress')).not.toBeInTheDocument();
  });

  it.each([403, 404])(
    'drops the cached failure detail when the dashboard read is then denied (%i)',
    async (status) => {
      const threadId = allocateEntityId('th');
      const dashboard = vi
        .fn()
        .mockResolvedValueOnce({
          now: {
            turnId: 'tu_failed',
            status: 'failed',
            step: null,
            lastEventAt: TIMESTAMP_NEW,
            stepsReportedLive: null,
          },
          turns: [
            {
              id: 'tu_failed',
              status: 'failed',
              error: {
                code: 'worker_governance_turn_failed',
                message: 'Worker reported terminal status: failed.',
                presentation: {
                  class: 'work',
                  summary: 'Tests failed in export_test',
                  actions: [],
                },
              },
              items: [],
            },
          ],
        })
        .mockRejectedValue(new ApiCallError(status, 'private-denial-detail', { code: 'denied' }));
      const queryClient = renderApp(
        '/needs-you',
        makeClient({
          operations: {
            'conversation.navigation': vi.fn().mockResolvedValue({
              items: [
                overviewConversation({
                  id: threadId,
                  name: 'Failed task',
                  preview: 'Earlier task',
                  activity: 'task',
                  state: 'idle',
                }),
              ],
            }),
            'thread.dashboard': dashboard,
          },
        })
      );

      expect(
        await screen.findByText('Task · Failed · Tests failed in export_test')
      ).toBeInTheDocument();
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: chatKeys.dashboard(WORKSPACE_A.id, threadId),
        });
      });
      await waitFor(() =>
        expect(screen.queryByRole('heading', { name: 'Failed task' })).not.toBeInTheDocument()
      );
    }
  );

  it('refreshes an idle task dashboard when navigation proves new activity', async () => {
    const threadId = allocateEntityId('th');
    let activityAt: string = TIMESTAMP_NEW;
    let failed = false;
    const navigation = vi.fn().mockImplementation(async () => ({
      items: [
        {
          ...overviewConversation({
            id: threadId,
            name: 'Quiet task',
            preview: 'Earlier work',
            activity: 'task',
            state: 'idle',
          }),
          lastActivityAt: activityAt,
        },
      ],
    }));
    const dashboard = vi.fn().mockImplementation(async () => ({
      now: {
        turnId: 'tu_current',
        status: failed ? 'failed' : 'completed',
        step: null,
        lastEventAt: activityAt,
        stepsReportedLive: null,
      },
      turns: [
        {
          id: 'tu_current',
          status: failed ? 'failed' : 'completed',
          error: failed
            ? {
                code: 'worker_governance_turn_failed',
                message: 'Worker reported terminal status: failed.',
                presentation: {
                  class: 'work',
                  summary: 'Build failed in pack_test',
                  actions: [],
                },
              }
            : null,
          items: [],
        },
      ],
    }));
    const queryClient = renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': navigation,
          'thread.dashboard': dashboard,
        },
      })
    );

    await waitFor(() => expect(dashboard).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Quiet task' })).not.toBeInTheDocument();

    failed = true;
    activityAt = '2026-07-21T12:00:00.000Z';
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.navigation(WORKSPACE_A.id) });
    });

    expect(
      await screen.findByText('Task · Failed · Build failed in pack_test')
    ).toBeInTheDocument();
  });

  it('exposes the status retry when the activity-triggered refresh fails', async () => {
    const user = userEvent.setup();
    const threadId = allocateEntityId('th');
    let activityAt: string = TIMESTAMP_NEW;
    let failed = false;
    let transientError: ApiCallError | null = null;
    const navigation = vi.fn().mockImplementation(async () => ({
      items: [
        {
          ...overviewConversation({
            id: threadId,
            name: 'Quiet task',
            preview: 'Earlier work',
            activity: 'task',
            state: 'idle',
          }),
          lastActivityAt: activityAt,
        },
      ],
    }));
    const dashboard = vi.fn().mockImplementation(async () => {
      if (transientError) {
        const error = transientError;
        transientError = null;
        throw error;
      }
      return {
        now: {
          turnId: 'tu_current',
          status: failed ? 'failed' : 'completed',
          step: null,
          lastEventAt: activityAt,
          stepsReportedLive: null,
        },
        turns: [
          {
            id: 'tu_current',
            status: failed ? 'failed' : 'completed',
            error: failed
              ? {
                  code: 'worker_governance_turn_failed',
                  message: 'Worker reported terminal status: failed.',
                  presentation: {
                    class: 'work',
                    summary: 'Build failed in pack_test',
                    actions: [],
                  },
                }
              : null,
            items: [],
          },
        ],
      };
    });
    const queryClient = renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': navigation,
          'thread.dashboard': dashboard,
        },
      })
    );

    await waitFor(() => expect(dashboard).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Quiet task' })).not.toBeInTheDocument();

    failed = true;
    activityAt = '2026-07-21T12:00:00.000Z';
    transientError = new ApiCallError(503, 'private-refresh-failure', { code: 'failed' });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.navigation(WORKSPACE_A.id) });
    });

    expect(await screen.findByText('Task · Status unavailable')).toBeInTheDocument();
    expect(screen.getByText("Couldn't load task status.")).toBeInTheDocument();
    expect(
      screen.getByText("Couldn't load task status.").closest('[role="alert"]')
    ).not.toHaveTextContent('private-refresh-failure');

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(
      await screen.findByText('Task · Failed · Build failed in pack_test')
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load task status.")).not.toBeInTheDocument();
  });

  it('exposes an unavailable task status with retry when the dashboard read fails', async () => {
    const user = userEvent.setup();
    const threadId = allocateEntityId('th');
    let failing = true;
    const dashboard = vi.fn().mockImplementation(async () => {
      if (failing) throw new ApiCallError(503, 'private-status-failure', { code: 'failed' });
      return {
        now: {
          turnId: 'tu_failed',
          status: 'failed',
          step: null,
          lastEventAt: TIMESTAMP_NEW,
          stepsReportedLive: null,
        },
        turns: [
          {
            id: 'tu_failed',
            status: 'failed',
            error: {
              code: 'worker_governance_turn_failed',
              message: 'Worker reported terminal status: failed.',
              presentation: {
                class: 'work',
                summary: 'Tests failed in export_test',
                actions: [],
              },
            },
            items: [],
          },
        ],
      };
    });
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': vi.fn().mockResolvedValue({
            items: [
              overviewConversation({
                id: threadId,
                name: 'Unsteady task',
                preview: 'Earlier work',
                activity: 'task',
                state: 'idle',
              }),
            ],
          }),
          'thread.dashboard': dashboard,
        },
      })
    );

    expect(await screen.findByRole('heading', { name: 'Unsteady task' })).toBeInTheDocument();
    expect(screen.getByText('Task · Status unavailable')).toBeInTheDocument();
    expect(screen.getByText("Couldn't load task status.")).toBeInTheDocument();
    expect(
      screen.getByText("Couldn't load task status.").closest('[role="alert"]')
    ).not.toHaveTextContent('private-status-failure');

    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(
      await screen.findByText('Task · Failed · Tests failed in export_test')
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load task status.")).not.toBeInTheDocument();
  });

  it.each([
    ['task', 'Open task', '/w/ws%2Fspace%20%3F%23%25/t/th%2Fspace%20%3F%23%25'],
    ['goal', 'Open goal', '/w/ws%2Fspace%20%3F%23%25/t/th%2Fspace%20%3F%23%25'],
  ] as const)(
    'encodes ongoing %s owner identifiers in its registered destination',
    async (activity, label, href) => {
      const workspaceId = 'ws/space ?#%';
      const item = overviewConversation({
        id: 'th/space ?#%',
        name: 'Encoded work',
        preview: '',
        activity,
        state: 'working',
      });
      renderApp(
        '/needs-you',
        makeClient({
          core: {},
          app: {},

          operations: {
            'conversation.navigation': vi.fn().mockResolvedValue({
              items: [
                {
                  ...item,
                  thread: {
                    ...item.thread,
                    owner: { kind: 'workspace', workspaceId: workspaceId },
                  },
                },
              ],
            }),

            'workspace.list': vi.fn().mockResolvedValue({
              items: [{ ...WORKSPACE_A, id: workspaceId }].map((workspace) => ({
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
        })
      );
      expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href);
    }
  );

  it('does not use an unnamed Task raw input as its display title', async () => {
    const item = overviewConversation({
      id: 'unnamed',
      name: 'Temporary',
      preview: '{"schemaVersion":1,"objective":"raw-input"}',
      activity: 'task',
      state: 'working',
    });
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'conversation.navigation': vi
            .fn()
            .mockResolvedValue({ items: [{ ...item, thread: { ...item.thread, name: null } }] }),
        },

        app: {},
      })
    );
    const main = await screen.findByRole('main', { name: 'Workspace' });
    expect(await within(main).findByRole('heading', { name: 'Task' })).toBeInTheDocument();
    expect(main).not.toHaveTextContent('raw-input');
  });

  it('denies an approval inline and keeps disabled approval actions read-only', async () => {
    const user = userEvent.setup();
    const respondApproval = vi.fn().mockResolvedValue({});
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'approval.respond': respondApproval,
          'attention.list': vi.fn().mockResolvedValue({
            items: [APPROVAL_ROW, DISABLED_APPROVAL_ROW],
          }),
        },

        core: {},
      })
    );
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    const activeRow = screen
      .getByRole('heading', { name: 'Scout asks to sign in to the vendor portal' })
      .closest('[class*="border-b"]') as HTMLElement;
    const readOnly = screen
      .getByRole('heading', { name: 'Read-only approval' })
      .closest('[class*="border-b"]') as HTMLElement;
    await user.click(within(readOnly).getByRole('button', { name: 'View request' }));
    await screen.findByText(/Approval actions are unavailable/);
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    await user.click(within(activeRow).getByRole('button', { name: 'View request' }));
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() =>
      expect(respondApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          approvalRequestId: 'ap1',
          ...{
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
            decision: 'denied',
            requestId: expect.any(String),
          },
        })
      )
    );
  });

  it('repeats an unanswered approval as the same request', async () => {
    const user = userEvent.setup();
    const respondApproval = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'private-approval-failure', { code: 'failed' }))
      .mockResolvedValue({});
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'approval.respond': respondApproval,
          'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }),
        },

        core: {},
      })
    );
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await grantApproval(user);
    await screen.findByText(unknownOutcome.approval);
    expect(document.body).not.toHaveTextContent('private-approval-failure');
    expect(respondApproval).toHaveBeenCalledOnce();
    const first = structuredClone(respondApproval.mock.calls[0]!);
    expect(requestIdFromCall(first)).toEqual(expect.any(String));
    await repeatChange(user);
    await waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(2));
    expect(respondApproval.mock.calls[1]).toEqual(first);
  });

  it('refreshes after a stale denial without sending a second request', async () => {
    const user = userEvent.setup();
    const respondApproval = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'stale', 'stale-private-denial'));
    // The request is gone once the decision was refused, however often the list was read before.
    const listHumanAttention = vi.fn(async () => ({
      items: respondApproval.mock.calls.length === 0 ? [APPROVAL_ROW] : [],
    }));
    renderApp(
      '/needs-you',
      makeClient({
        operations: { 'approval.respond': respondApproval, 'attention.list': listHumanAttention },

        core: {},
      })
    );
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await inspectApproval();
    const readsBefore = listHumanAttention.mock.calls.length;
    await user.click(await screen.findByRole('button', { name: 'Deny' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/no longer current/i);
    expect(alert).not.toHaveTextContent('stale-private-denial');
    await waitFor(() => expect(listHumanAttention.mock.calls.length).toBeGreaterThan(readsBefore));
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(respondApproval).toHaveBeenCalledTimes(1);
  });

  it('disables approval actions while a decision is pending', async () => {
    const user = userEvent.setup();
    const respondApproval = vi.fn().mockReturnValue(new Promise(() => {}));
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'approval.respond': respondApproval,
          'attention.list': vi.fn().mockResolvedValue({ items: [APPROVAL_ROW] }),
        },

        core: {},
      })
    );
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await grantApproval(user);
    await waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('rereads the original Workspace after a decision even if selection changes', async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    const respondApproval = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const listHumanAttention = vi
      .fn()
      .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({
        items: workspaceId === WORKSPACE_A.id ? [APPROVAL_ROW] : [],
      }));
    const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/needs-you',
      makeClient({
        core: {},
        app: {},

        operations: {
          'approval.respond': respondApproval,
          'attention.list': listHumanAttention,
          'conversation.navigation': listConversationNavigation,

          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );
    expect(
      await screen.findByText('Scout asks to sign in to the vendor portal')
    ).toBeInTheDocument();
    await grantApproval(user);
    await waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(1));
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    const attentionReadsBefore = callsOn(listHumanAttention, WORKSPACE_A.id).length;
    const navigationReadsBefore = callsOn(listConversationNavigation, WORKSPACE_A.id).length;
    await act(async () => {
      finish({});
    });
    // The global view keeps Workspace A mounted, so settlement is proved by its exact reread.
    await waitFor(() => {
      expect(callsOn(listHumanAttention, WORKSPACE_A.id).length).toBeGreaterThan(
        attentionReadsBefore
      );
      expect(callsOn(listConversationNavigation, WORKSPACE_A.id).length).toBeGreaterThan(
        navigationReadsBefore
      );
    });
  });

  it('keeps a denied row from blocking another approval when another Workspace is selected', async () => {
    const user = userEvent.setup();
    const respondApproval = vi
      .fn()
      .mockRejectedValue(await coreFailure(403, 'workspace_access_denied', 'private-denial'));
    const other = {
      ...APPROVAL_ROW,
      id: 'other-approval',
      itemId: SECOND_ITEM,
      title: 'Another approval',
      source: { ...APPROVAL_ROW.source, approvalRequestId: 'ap2', itemId: SECOND_ITEM },
    };
    renderApp(
      '/needs-you',
      makeClient({
        core: {},
        app: {},

        operations: {
          'approval.respond': respondApproval,

          'attention.list': vi
            .fn()
            .mockImplementation(async ({ workspaceId: id }: { workspaceId: string }) => ({
              items: id === WORKSPACE_A.id ? [APPROVAL_ROW, other] : [],
            })),
          'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),

          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );
    await screen.findByRole('heading', { name: 'Another approval' });
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'View request' })).toHaveLength(2)
    );
    await grantApproval(user);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Access denied.');
    expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await inspectApproval('Another approval');
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    // Workspace selection does not hide part of the global queue or its decision failure.
    expect(
      screen.getByRole('heading', { name: 'Scout asks to sign in to the vendor portal' })
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Another approval' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Access denied.');
    expect(
      within(screen.getByRole('alert')).queryByRole('button', { name: 'Try again' })
    ).not.toBeInTheDocument();
    expect(respondApproval).toHaveBeenCalledTimes(1);
  });

  it('retries an Artifact review with the same request identity', async () => {
    const user = userEvent.setup();
    const submitArtifactReviewDecision = vi
      .fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValue({});
    const row = {
      ...APPROVAL_ROW,
      id: 'review',
      kind: 'artifact_review',
      title: 'Review report',
      artifactId: 'ar_00000000-0000-74db-816f-1af8204a4ae4',
      artifactVersion: 1,
      source: {
        type: 'artifact_review',
        reviewId: allocateEntityId('arev'),
        threadId: APPROVAL_ROW.threadId,
        turnId: APPROVAL_ROW.turnId,
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        artifactId: 'ar_00000000-0000-74db-816f-1af8204a4ae4',
        artifactVersion: 1,
      },
      actions: [{ kind: 'accept_review', label: 'Accept', disabled: false }],
    };
    const contentDigest = `sha256:${'f'.repeat(64)}`;
    const { artifactId, workspaceId, threadId, turnId, reviewId, artifactVersion } = row.source;
    renderApp(
      '/needs-you',
      makeClient({
        app: {},

        operations: {
          'attention.list': vi.fn().mockResolvedValue({ items: [row] }),
          'artifact.read': vi.fn().mockResolvedValue({
            id: artifactId,
            workspaceId,
            threadId,
            turnId,
            version: artifactVersion,
            kind: 'report',
            title: 'Report draft',
            status: 'ready',
            contentDigest,
            content: { format: 'text', body: 'Exact report body' },
            origin: { kind: 'turn-output', threadId, turnId, requestId: 'draft' },
            createdAt: TIMESTAMP_OLD,
            updatedAt: TIMESTAMP_OLD,
          }),
          'artifact.review-list': vi.fn().mockResolvedValue({
            reviews: [
              {
                workspaceId,
                artifactId,
                artifactVersion,
                reviewId,
                contentDigest,
                sourceThreadId: threadId,
                sourceTurnId: turnId,
                materialProposal: null,
                createdAt: TIMESTAMP_OLD,
                decision: null,
                feedback: null,
              },
            ],
          }),
          'artifact.review.decide': submitArtifactReviewDecision,
        },
      })
    );
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Review' }));
    await screen.findByText('Exact report body');
    const accept = await screen.findByRole('button', { name: 'Accept' });
    await waitFor(() => expect(accept).toBeEnabled());
    await user.click(accept);
    expect(await screen.findByText(unknownOutcome.review)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(submitArtifactReviewDecision).toHaveBeenCalledOnce();
    const first = structuredClone(submitArtifactReviewDecision.mock.calls[0]);
    await repeatChange(user);
    await waitFor(() => expect(submitArtifactReviewDecision).toHaveBeenCalledTimes(2));
    expect(submitArtifactReviewDecision.mock.calls[0][0]).toMatchObject({
      decision: 'accepted',
      requestId: expect.any(String),
    });
    expect(submitArtifactReviewDecision.mock.calls[1]).toEqual(first);
  });

  it('opens an Artifact Review for inspection and does not decide it inline', async () => {
    renderApp(
      '/needs-you',
      makeClient({
        operations: {
          'attention.list': vi.fn().mockResolvedValue({ items: [ARTIFACT_INSPECTION_ROW] }),
        },
      })
    );
    expect(await screen.findByText('Review worker output')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open goal' })).toHaveAttribute(
      'href',
      '/w/ws_00000000-0000-73c3-900f-8d310e4ba201/t/th_00000000-0000-7bc1-aed1-ff6f35ab7b65/artifacts/ar_00000000-0000-74db-816f-1af8204a4ae4?review=rev1&version=1'
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept review' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request refinement' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry work' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Abort goal' })).not.toBeInTheDocument();
  });

  it('shows the reviewed Artifact’s source Thread and returns to its Goal without deciding', async () => {
    const user = userEvent.setup();
    const { workspaceId, threadId, artifactId, artifactVersion } = ARTIFACT_INSPECTION_ROW;
    const turnId = allocateEntityId('tu');
    const reviewId = deriveEntityId('arev', [workspaceId, artifactId, artifactVersion]);
    const row = {
      ...ARTIFACT_INSPECTION_ROW,
      id: `artifact-review:${reviewId}`,
      reviewId,
      turnId,
      source: { ...ARTIFACT_INSPECTION_ROW.source, reviewId, turnId },
    };
    const contentDigest = `sha256:${'a'.repeat(64)}`;
    const readArtifact = vi.fn().mockResolvedValue({
      id: artifactId,
      workspaceId,
      threadId,
      version: artifactVersion,
      contentDigest,
      title: 'Exact worker output',
      content: { format: 'text', body: 'Exact output bytes.' },
    });
    const readReviews = vi.fn().mockResolvedValue({
      reviews: [
        {
          workspaceId,
          artifactId,
          artifactVersion,
          reviewId,
          contentDigest,
          sourceThreadId: threadId,
          sourceTurnId: turnId,
          decision: null,
          materialProposal: null,
        },
      ],
    });
    const readGoal = vi.fn<CoreClient['operations']['goal.read']>().mockResolvedValue({
      goal: null,
      cards: [],
      tasks: [],
      requests: [],
    });
    const client = makeClient({
      operations: {
        'attention.list': vi.fn().mockResolvedValue({ items: [row] }),
        'artifact.read': readArtifact,
        'artifact.review-list': readReviews,
        'goal.read': readGoal,
      },
    });
    renderApp('/needs-you', client);
    await user.click(await screen.findByRole('link', { name: 'Open goal' }));

    expect(await screen.findByText('Exact output bytes.')).toBeInTheDocument();
    expect(readArtifact.mock.calls).toEqual([[{ workspaceId, artifactId }]]);
    expect(readReviews.mock.calls).toEqual([[{ workspaceId, artifactId }]]);
    const provenance = screen.getByRole('complementary', { name: 'Provenance and review' });
    expect(within(provenance).getByText(threadId, { exact: true })).toBeInTheDocument();
    const back = screen.getByRole('link', { name: /back to goal/i });
    expect(back).toHaveAttribute('href', `/w/${workspaceId}/t/${threadId}?lens=plan`);
    await user.click(back);
    expect(await screen.findByRole('heading', { name: 'Create Goal' })).toBeInTheDocument();
    expect(readGoal.mock.calls).toEqual([[{ workspaceId, threadId }]]);
    expect(client.operations['artifact.review.decide']).not.toHaveBeenCalled();
  });

  describe('across every Workspace the user belongs to (pilot scenario 1)', () => {
    const B_QUESTION_THREAD = 'th_00000000-0000-7c00-b9fc-382312fdf4b1';
    const B_TASK_THREAD = 'th_00000000-0000-7c00-b9fc-382312fdf4b2';
    const B_DONE_THREAD = 'th_00000000-0000-7c00-b9fc-382312fdf4b3';
    const A_TASK_THREAD = 'th_00000000-0000-7c00-b9fc-382312fdf4a2';
    const A_DONE_THREAD = 'th_00000000-0000-7c00-b9fc-382312fdf4a3';
    const B_QUESTION_ROW = {
      ...OPEN_ONLY_ROW,
      id: 'question:qb',
      workspaceId: WORKSPACE_B.id,
      threadId: B_QUESTION_THREAD,
      title: 'Choose the audit scope',
      summary: 'Which vendors are in scope?',
      createdAt: TIMESTAMP_OLD,
      source: { ...OPEN_ONLY_ROW.source, workspaceId: WORKSPACE_B.id, threadId: B_QUESTION_THREAD },
      actions: [
        {
          kind: 'open_thread',
          label: 'Open',
          method: 'GET',
          href: `/api/workspaces/${WORKSPACE_B.id}/threads/${B_QUESTION_THREAD}`,
        },
      ],
    };

    /** One working Task row of conversation navigation, owned by the given Workspace. */
    function workingTask(workspaceId: string, id: string, name: string) {
      const item = overviewConversation({
        id,
        name,
        preview: name,
        activity: 'task',
        state: 'working',
      });
      return { ...item, thread: { ...item.thread, owner: { kind: 'workspace', workspaceId } } };
    }

    /** A Workspace dashboard whose bounded recent completions hold one finished Turn. */
    function finished(workspaceId: string, threadId: string, title: string, completedAt: string) {
      return {
        workspace: { id: workspaceId, name: title },
        counts: { ...WORKSPACE_COUNTS, providerCount: 1 },
        defaultContext: { agentId: null },
        agentHealth: [],
        recentThreads: [],
        activeWork: [],
        recentCompletions: [
          {
            threadId,
            title,
            turnId: `tu_${threadId.slice(3)}`,
            completedAt,
            artifactCount: 1,
            summary: null,
          },
        ],
        attentionNeeded: [],
      };
    }

    /** Core fake for a user who belongs to Market research (selected) and Second workspace. */
    function twoWorkspaceClient() {
      const byWorkspace = <T,>(a: T, b: T) =>
        vi
          .fn()
          .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
            workspaceId === WORKSPACE_B.id ? b : a
          );
      return makeClient({
        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
              membershipStatus: 'active' as const,
              accessCause: 'membership' as const,
              workspace,
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            })),
          }),
          'attention.list': byWorkspace({ items: [OPEN_ONLY_ROW] }, { items: [B_QUESTION_ROW] }),
          'conversation.navigation': byWorkspace(
            { items: [workingTask(WORKSPACE_A.id, A_TASK_THREAD, 'Pricing analysis')] },
            { items: [workingTask(WORKSPACE_B.id, B_TASK_THREAD, 'Vendor audit')] }
          ),
          'workspace.dashboard': byWorkspace(
            finished(WORKSPACE_A.id, A_DONE_THREAD, 'Market summary', TIMESTAMP_OLD),
            finished(WORKSPACE_B.id, B_DONE_THREAD, 'Audit notes', TIMESTAMP_NEW)
          ),
          'thread.dashboard': vi.fn().mockResolvedValue({
            now: {
              turnId: 'tu_running',
              status: 'running',
              step: null,
              lastEventAt: TIMESTAMP_NEW,
              stepsReportedLive: null,
            },
            turns: [{ id: 'tu_running', status: 'running', error: null, items: [] }],
            pendingRequests: [],
          }),
        },
      });
    }

    /** The list row that holds one row heading. */
    function rowOf(name: string) {
      return screen.getByRole('heading', { name }).closest('[class*="border-b"]') as HTMLElement;
    }

    /** Proves one merged Needs-you screen: decisions, ongoing work, and finished work from both Workspaces. */
    async function expectBothWorkspaces(client: CoreClient) {
      const main = await screen.findByRole('main', { name: 'Workspace' });
      const older = await within(main).findByRole('heading', { name: 'Choose the audit scope' });
      const newer = within(main).getByRole('heading', { name: 'Answer required' });
      // Longest waiting first, across Workspaces.
      expect(older.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rowOf('Choose the audit scope')).toHaveTextContent(WORKSPACE_B.name);
      expect(rowOf('Answer required')).toHaveTextContent(WORKSPACE_A.name);
      expect(within(main).getByText('2 need you')).toBeInTheDocument();

      await within(main).findByRole('heading', { name: 'Vendor audit' });
      const audit = rowOf('Vendor audit');
      expect(audit).toHaveTextContent(WORKSPACE_B.name);
      expect(within(audit).getByRole('link', { name: 'Open task' })).toHaveAttribute(
        'href',
        `/w/${WORKSPACE_B.id}/t/${B_TASK_THREAD}`
      );
      expect(within(main).getByRole('heading', { name: 'Pricing analysis' })).toBeInTheDocument();

      await within(main).findByRole('heading', { name: 'Audit notes' });
      const notes = rowOf('Audit notes');
      expect(notes).toHaveTextContent(WORKSPACE_B.name);
      expect(within(notes).getByRole('link', { name: /^Open/ })).toHaveAttribute(
        'href',
        `/w/${WORKSPACE_B.id}/t/${B_DONE_THREAD}`
      );
      const summary = within(main).getByRole('heading', { name: 'Market summary' });
      // Newest finished first, across Workspaces.
      expect(
        within(main)
          .getByRole('heading', { name: 'Audit notes' })
          .compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      for (const operation of [
        'attention.list',
        'conversation.navigation',
        'workspace.dashboard',
      ]) {
        expect(
          vi
            .mocked(client.operations[operation as 'attention.list'])
            .mock.calls.some(([input]) => input?.workspaceId === WORKSPACE_B.id)
        ).toBe(true);
      }
    }

    it('shows both Workspaces on a laptop and counts both in the sidebar', async () => {
      const client = twoWorkspaceClient();
      renderApp('/needs-you', client);
      await expectBothWorkspaces(client);
      const sidebar = screen.getByRole('navigation', { name: 'Primary workspace navigation' });
      await waitFor(() => expect(within(sidebar).getByText('2 need you')).toBeInTheDocument());
    });

    it('shows both Workspaces on a phone without opening More', async () => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: query !== '(min-width: 800px)',
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      })) as unknown as typeof window.matchMedia;
      try {
        const client = twoWorkspaceClient();
        renderApp('/', client);
        const sections = await screen.findByRole('navigation', { name: 'Sections' });
        expect(within(sections).getByRole('button', { name: 'Needs you' })).toHaveAttribute(
          'aria-current',
          'page'
        );
        expect(
          screen.queryByRole('navigation', { name: 'Primary workspace navigation' })
        ).not.toBeInTheDocument();
        await expectBothWorkspaces(client);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    function admissions(
      workspaces: ReadonlyArray<{
        id: string;
        name: string;
        kind: string;
        status: string;
        counts: typeof WORKSPACE_COUNTS;
        createdAt: string;
        updatedAt: string;
      }>
    ) {
      return {
        items: workspaces.map((workspace) => ({
          membershipStatus: 'active' as const,
          accessCause: 'membership' as const,
          workspace,
          isOwner: true,
          membershipRevision: 1,
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          registryRevision: 1,
        })),
      };
    }

    function emptySyncOperations() {
      return {
        'sync.review-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.input-snapshot-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.materialization-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.output-manifest-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.change-set-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.staged-review-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.apply-plan-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.apply-result-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.reconciliation-list': vi.fn().mockResolvedValue({ items: [] }),
        'sync.quarantine-list': vi.fn().mockResolvedValue({ items: [] }),
      };
    }

    it('opens a Workspace review destination in the Workspace that raised it', async () => {
      const user = userEvent.setup();
      const reviewRow = {
        id: 'workspace-review:wr_b',
        kind: 'workspace_review',
        workspaceId: WORKSPACE_B.id,
        title: 'Review workspace B changes',
        summary: 'Staged worker changes are waiting.',
        severity: 'needs_input',
        createdAt: TIMESTAMP_OLD,
        recommendedAction: 'Review the staged workspace changes.',
        source: {
          type: 'workspace_review',
          reviewId: 'wr_b',
          changeSetId: 'cs_b',
          workspaceId: WORKSPACE_B.id,
          status: 'pending',
        },
        actions: [{ kind: 'open_artifact', label: 'Open review', method: 'GET' }],
      };
      const sync = emptySyncOperations();
      const listReview = sync['sync.review-list'];
      const byWorkspace = <T,>(a: T, b: T) =>
        vi
          .fn()
          .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
            workspaceId === WORKSPACE_B.id ? b : a
          );
      const client = makeClient({
        operations: {
          ...sync,
          'workspace.list': vi.fn().mockResolvedValue(admissions([WORKSPACE_A, WORKSPACE_B])),
          'attention.list': byWorkspace({ items: [] }, { items: [reviewRow] }),
          'conversation.navigation': byWorkspace({ items: [] }, { items: [] }),
          'workspace.dashboard': byWorkspace(
            {
              ...finished(WORKSPACE_A.id, A_DONE_THREAD, 'Market summary', TIMESTAMP_OLD),
              recentCompletions: [],
            },
            {
              ...finished(WORKSPACE_B.id, B_DONE_THREAD, 'Audit notes', TIMESTAMP_NEW),
              recentCompletions: [],
            }
          ),
        },
      });
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id });
      renderApp('/needs-you', client);

      await user.click(await screen.findByRole('link', { name: 'Open workspace changes' }));
      await waitFor(() => expect(listReview).toHaveBeenCalled());
      expect(listReview).toHaveBeenCalledWith({ workspaceId: WORKSPACE_B.id });
    });

    it('drops a Workspace attention row and its actions after that Workspace refresh is denied', async () => {
      const denied = new ApiCallError(403, 'Workspace access denied.', {
        code: 'workspace_access_denied',
      });
      const listAttention = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
          if (workspaceId !== WORKSPACE_B.id) return { items: [] };
          return { items: [B_QUESTION_ROW] };
        });
      const client = makeClient({
        operations: {
          'workspace.list': vi.fn().mockResolvedValue(admissions([WORKSPACE_A, WORKSPACE_B])),
          'attention.list': listAttention,
        },
      });
      const queryClient = renderApp('/needs-you', client);
      expect(await screen.findByText('Choose the audit scope')).toBeInTheDocument();

      listAttention.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId !== WORKSPACE_B.id) return { items: [] };
        throw denied;
      });
      await act(() =>
        queryClient.invalidateQueries({ queryKey: workspaceKeys.attention(WORKSPACE_B.id) })
      );

      expect(await screen.findByText(/Couldn't load what needs you/i)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.queryByText('Choose the audit scope')).not.toBeInTheDocument()
      );
      expect(screen.queryByRole('link', { name: 'Open thread' })).not.toBeInTheDocument();
    });

    it.each([
      ['desktop', 'administrator'],
      ['phone', 'administrator'],
      ['desktop', 'member'],
      ['phone', 'member'],
    ] as const)(
      'shows first-use guidance from the signed-in personal-only %s landing as %s',
      async (layout, role) => {
        const originalMatchMedia = window.matchMedia;
        if (layout === 'phone') {
          window.matchMedia = ((query: string) => ({
            matches: query !== '(min-width: 800px)',
            media: query,
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => true,
          })) as unknown as typeof window.matchMedia;
        }
        try {
          const personal = { ...WORKSPACE_A, kind: 'personal' as const, name: 'Quick Chat' };
          const user = userEvent.setup();
          const client = welcomeClient(role, admissions([personal]));
          renderApp('/', client);
          const welcome = await screen.findByRole('link', { name: /set up openkit/i });
          await user.click(welcome);
          await expectWelcome(client, role);
        } finally {
          window.matchMedia = originalMatchMedia;
        }
      }
    );

    it('offers a retry when Core cannot list Workspaces', async () => {
      const user = userEvent.setup();
      const listWorkspaces = vi
        .fn()
        .mockResolvedValueOnce(admissions([WORKSPACE_A]))
        .mockRejectedValueOnce(operationFailed('Workspace list unavailable'))
        .mockResolvedValue(admissions([WORKSPACE_A]));
      const client = makeClient({
        operations: { 'workspace.list': listWorkspaces },
      });
      const queryClient = renderApp('/needs-you', client);
      expect(await screen.findByText("You're all caught up")).toBeInTheDocument();

      await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
      expect(await screen.findByText("Couldn't load workspaces.")).toBeInTheDocument();
      expect(screen.queryByLabelText('Loading')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
      expect(listWorkspaces).toHaveBeenCalledTimes(3);
    });

    it('keeps Needs you when the connection drops and the same person reconnects', async () => {
      const listWorkspaces = vi
        .fn()
        .mockResolvedValueOnce(admissions([WORKSPACE_A]))
        .mockRejectedValueOnce(new TypeError('network dropped'))
        .mockResolvedValueOnce(admissions([WORKSPACE_A]));
      const client = makeClient({
        operations: { 'workspace.list': listWorkspaces },
      });
      const queryClient = renderApp('/needs-you', client);
      expect(await screen.findByText("You're all caught up")).toBeVisible();

      for (const call of [2, 3]) {
        await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
        expect(listWorkspaces).toHaveBeenCalledTimes(call);
        expect(await screen.findByText("You're all caught up")).toBeVisible();
        expect(screen.queryByText("Couldn't load workspaces.")).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Loading')).not.toBeInTheDocument();
      }
    });

    function bothWorkspaceAttention(listAttention: ReturnType<typeof vi.fn>) {
      return makeClient({
        operations: {
          'workspace.list': vi.fn().mockResolvedValue(admissions([WORKSPACE_A, WORKSPACE_B])),
          'attention.list': listAttention,
        },
      });
    }

    /** B's next attention read is empty; A's row stays. */
    function emptyBAttention(listAttention: ReturnType<typeof vi.fn>) {
      listAttention.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId !== WORKSPACE_B.id) return { items: [OPEN_ONLY_ROW] };
        return { items: [] };
      });
    }

    it('drops a Workspace attention row when its refetch stays on the same millisecond', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-21T12:00:00.000Z'));
      try {
        const listAttention = vi
          .fn()
          .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
            if (workspaceId !== WORKSPACE_B.id) return { items: [OPEN_ONLY_ROW] };
            return { items: [B_QUESTION_ROW] };
          });
        const queryClient = renderApp('/needs-you', bothWorkspaceAttention(listAttention));
        expect(
          await screen.findByRole('heading', { name: 'Choose the audit scope' })
        ).toBeInTheDocument();
        const key = workspaceKeys.attention(WORKSPACE_B.id);
        const updatedAt = queryClient.getQueryState(key)?.dataUpdatedAt;
        expect(updatedAt).toBe(Date.now());

        emptyBAttention(listAttention);
        await act(async () => {
          await queryClient.refetchQueries({ queryKey: key });
        });

        expect(queryClient.getQueryData(key)).toEqual([]);
        expect(queryClient.getQueryState(key)?.dataUpdatedAt).toBe(updatedAt);
        await waitFor(() =>
          expect(
            screen.queryByRole('heading', { name: 'Choose the audit scope' })
          ).not.toBeInTheDocument()
        );
        expect(screen.getByRole('heading', { name: 'Answer required' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops a Workspace attention row when the query cache replaces it at the same updatedAt', async () => {
      const listAttention = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
          if (workspaceId !== WORKSPACE_B.id) return { items: [OPEN_ONLY_ROW] };
          return { items: [B_QUESTION_ROW] };
        });
      const queryClient = renderApp('/needs-you', bothWorkspaceAttention(listAttention));
      expect(
        await screen.findByRole('heading', { name: 'Choose the audit scope' })
      ).toBeInTheDocument();
      const key = workspaceKeys.attention(WORKSPACE_B.id);
      const updatedAt = queryClient.getQueryState(key)?.dataUpdatedAt;
      expect(typeof updatedAt).toBe('number');

      act(() => {
        queryClient.setQueryData(key, [], { updatedAt });
      });

      expect(queryClient.getQueryData(key)).toEqual([]);
      expect(queryClient.getQueryState(key)?.dataUpdatedAt).toBe(updatedAt);
      await waitFor(() =>
        expect(
          screen.queryByRole('heading', { name: 'Choose the audit scope' })
        ).not.toBeInTheDocument()
      );
      expect(screen.getByRole('heading', { name: 'Answer required' })).toBeInTheDocument();
    });

    it('keeps row focus when Workspace discovery adds another Workspace', async () => {
      const first = admissions([WORKSPACE_A]);
      const both = admissions([WORKSPACE_A, WORKSPACE_B]);
      const listWorkspaces = vi.fn().mockResolvedValue(first);
      const task = workingTask(WORKSPACE_A.id, A_TASK_THREAD, 'Pricing analysis');
      const navigation = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
          workspaceId === WORKSPACE_A.id ? { items: [task] } : { items: [] }
        );
      const client = makeClient({
        operations: {
          'workspace.list': listWorkspaces,
          'conversation.navigation': navigation,
        },
      });
      const queryClient = renderApp('/needs-you', client);
      const open = await screen.findByRole('link', { name: 'Open task' });
      open.focus();
      expect(document.activeElement).toBe(open);

      listWorkspaces.mockResolvedValue(both);
      await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
      await waitFor(() =>
        expect(navigation).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceId: WORKSPACE_B.id })
        )
      );
      expect(open.isConnected).toBe(true);
      expect(document.activeElement).toBe(open);
    });

    it('keeps an Open thread focused when Workspace discovery adds another Workspace', async () => {
      const first = admissions([WORKSPACE_A]);
      const both = admissions([WORKSPACE_A, WORKSPACE_B]);
      const listWorkspaces = vi.fn().mockResolvedValue(first);
      const listAttention = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
          workspaceId === WORKSPACE_A.id ? { items: [OPEN_ONLY_ROW] } : { items: [] }
        );
      const client = makeClient({
        operations: {
          'workspace.list': listWorkspaces,
          'attention.list': listAttention,
        },
      });
      const queryClient = renderApp('/needs-you', client);
      const open = await screen.findByRole('link', { name: 'Open thread' });
      open.focus();
      expect(document.activeElement).toBe(open);

      listWorkspaces.mockResolvedValue(both);
      await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
      await waitFor(() =>
        expect(
          listAttention.mock.calls.some(([input]) => input?.workspaceId === WORKSPACE_B.id)
        ).toBe(true)
      );
      expect(open.isConnected).toBe(true);
      expect(document.activeElement).toBe(open);
    });

    it('keeps row focus when Workspace discovery adds another Workspace under StrictMode', async () => {
      const first = admissions([WORKSPACE_A]);
      const both = admissions([WORKSPACE_A, WORKSPACE_B]);
      const listWorkspaces = vi.fn().mockResolvedValue(first);
      const task = workingTask(WORKSPACE_A.id, A_TASK_THREAD, 'Pricing analysis');
      const navigation = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
          workspaceId === WORKSPACE_A.id ? { items: [task] } : { items: [] }
        );
      const client = makeClient({
        operations: {
          'workspace.list': listWorkspaces,
          'conversation.navigation': navigation,
        },
      });
      const queryClient = renderApp('/needs-you', client, { strict: true });
      const open = await screen.findByRole('link', { name: 'Open task' });
      open.focus();
      expect(document.activeElement).toBe(open);

      listWorkspaces.mockResolvedValue(both);
      await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
      await waitFor(() =>
        expect(navigation).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceId: WORKSPACE_B.id })
        )
      );
      expect(open.isConnected).toBe(true);
      expect(document.activeElement).toBe(open);
    });

    it('keeps an Open thread focused when Workspace discovery adds another Workspace under StrictMode', async () => {
      const first = admissions([WORKSPACE_A]);
      const both = admissions([WORKSPACE_A, WORKSPACE_B]);
      const listWorkspaces = vi.fn().mockResolvedValue(first);
      const listAttention = vi
        .fn()
        .mockImplementation(async ({ workspaceId }: { workspaceId: string }) =>
          workspaceId === WORKSPACE_A.id ? { items: [OPEN_ONLY_ROW] } : { items: [] }
        );
      const client = makeClient({
        operations: {
          'workspace.list': listWorkspaces,
          'attention.list': listAttention,
        },
      });
      const queryClient = renderApp('/needs-you', client, { strict: true });
      const open = await screen.findByRole('link', { name: 'Open thread' });
      open.focus();
      expect(document.activeElement).toBe(open);

      listWorkspaces.mockResolvedValue(both);
      await act(() => queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }));
      await waitFor(() =>
        expect(
          listAttention.mock.calls.some(([input]) => input?.workspaceId === WORKSPACE_B.id)
        ).toBe(true)
      );
      expect(open.isConnected).toBe(true);
      expect(document.activeElement).toBe(open);
    });

    it("shows Workspace B's next navigation page without dropping focus", async () => {
      const nextThread = 'th_00000000-0000-7c00-b9fc-382312fdf4b4';
      const navigation = vi
        .fn()
        .mockImplementation(
          async ({ workspaceId, cursor }: { workspaceId: string; cursor?: string }) => {
            if (workspaceId !== WORKSPACE_B.id) {
              return {
                items: [workingTask(WORKSPACE_A.id, A_TASK_THREAD, 'Pricing analysis')],
                nextCursor: null,
              };
            }
            if (cursor === 'page-2') {
              return {
                items: [workingTask(WORKSPACE_B.id, nextThread, 'Vendor follow-up')],
                nextCursor: null,
              };
            }
            return {
              items: [workingTask(WORKSPACE_B.id, B_TASK_THREAD, 'Vendor audit')],
              nextCursor: 'page-2',
            };
          }
        );
      renderApp(
        '/needs-you',
        makeClient({
          operations: {
            'workspace.list': vi.fn().mockResolvedValue(admissions([WORKSPACE_A, WORKSPACE_B])),
            'conversation.navigation': navigation,
          },
        })
      );
      await screen.findByRole('heading', { name: 'Pricing analysis' });
      const open = within(rowOf('Pricing analysis')).getByRole('link', { name: 'Open task' });
      open.focus();
      expect(document.activeElement).toBe(open);

      fireEvent.click(await screen.findByRole('button', { name: 'Load more in Second workspace' }));
      expect(await screen.findByRole('heading', { name: 'Vendor follow-up' })).toBeInTheDocument();
      expect(open.isConnected).toBe(true);
      expect(document.activeElement).toBe(open);
    });
  });
});

describe('Agents (board 08)', () => {
  it('explains that a disabled agent cannot start work without inferring its private reason', async () => {
    const client = makeClient({
      operations: {
        'agent.list': vi.fn().mockResolvedValue({
          items: [{ ...AGENT_READY, status: 'disabled' }],
        }),
      },
    });
    renderApp('/agents', client);
    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(screen.getByText('This agent is disabled and cannot start work.')).toBeInTheDocument();
    expect(screen.getByText('Resting')).toBeInTheDocument();
  });

  it('lists agents with plain-language readiness', async () => {
    const client = makeClient({
      operations: {
        'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY, AGENT_WORKING] }),
      },
    });
    renderApp('/agents', client);
    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(screen.getByText('Scout')).toBeInTheDocument();
    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
  });

  it('reveals diagnostics behind View details', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: { 'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }) },
    });
    renderApp('/agents', client);
    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    const details = screen.getByText('View details').closest('details');
    expect(details).toBeTruthy();
    expect(details).not.toHaveAttribute('open');
    await user.click(within(details as HTMLElement).getByText('View details'));
    expect(details).toHaveAttribute('open');
    expect(within(details as HTMLElement).getByText(/gpt-test/i)).toBeInTheDocument();
    expect(within(details as HTMLElement).getByText(/Healthy/i)).toBeInTheDocument();
  });

  it('shows the empty state when no agents are configured', async () => {
    renderApp('/agents', makeClient());
    expect(await screen.findByText(/No agents yet/i)).toBeInTheDocument();
  });

  it('lists a selected Workspace Codex Agent with no role as Worker without claiming ready', async () => {
    const getWorkspaceResources = vi.fn().mockResolvedValue({
      knowledge: [],
      skills: [],
      agents: [AGENT_CODEX],
      models: [],
    });
    const list = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/agents',
      makeClient({
        core: {},
        operations: { 'agent.list': list, 'workspace.resources': getWorkspaceResources },
      })
    );

    expect(await screen.findByText('Codex Agent')).toBeInTheDocument();
    expect(screen.getByText('Worker')).toBeInTheDocument();
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0);
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
    expect(screen.queryByText('Internal worker')).not.toBeInTheDocument();
    expect(screen.queryByText(/Coding/)).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
    expect(getWorkspaceResources).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id });
  });
});

/** Builds one browser directory-picker file with a nested relative path. */
function catalogRelativeFile(content: string, relativePath: string) {
  const file = new File([content], relativePath.split('/').pop() ?? relativePath, {
    type: 'text/markdown',
  });
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

/**
 * Installs a live FileList that empties in place when the input value is cleared,
 * matching native directory inputs. Static userEvent FileList mocks do not.
 */
function bindLiveDirectoryFiles(input: HTMLInputElement, selected: File[]) {
  const files = [...selected];
  Object.defineProperty(input, 'files', {
    configurable: true,
    get: () => files,
  });
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => (files[0] ? `C:\\fakepath\\${files[0].name}` : ''),
    set(next: string) {
      if (next === '') files.length = 0;
    },
  });
}

/** Dispatches change with a native-like live FileList, then flushes file reads. */
async function changeLiveDirectoryFiles(input: HTMLInputElement, selected: File[]) {
  bindLiveDirectoryFiles(input, selected);
  await act(async () => {
    fireEvent.change(input);
    await Promise.all(selected.map((file) => file.arrayBuffer()));
  });
}

describe('Catalog', () => {
  const reviewed: ConfigReadSet = {
    expectedRevision: `sha256:${'1'.repeat(64)}`,
    targetGeneration: `sha256:${'f'.repeat(64)}`,
    dependencies: [
      {
        kind: 'policy',
        target: 'server',
        status: 'resolved',
        revisionId: `sha256:${'e'.repeat(64)}`,
      },
    ],
  };
  const refreshed = { ...reviewed, expectedRevision: `sha256:${'2'.repeat(64)}` };
  const emptyCatalog: WorkspaceCatalogSummary = {
    revision: 2,
    readSet: reviewed,
    candidates: [],
    skills: [],
    mcp: [],
    plugins: [],
  };

  it('exposes whether Skill history is expanded', async () => {
    const user = userEvent.setup();
    const get = vi.fn().mockResolvedValue({
      revision: 3,
      candidates: [],
      skills: [
        {
          availability: 'available',
          currentDigest: `sha256:${'a'.repeat(64)}`,
          description: null,
          displayName: 'Repo guidelines',
          id: 'repo-guidelines',
          pinDigest: null,
          versions: [{ createdAt: TIMESTAMP_NEW, digest: `sha256:${'a'.repeat(64)}` }],
        },
      ],
      mcp: [],
      plugins: [],
    });
    renderApp('/catalog', makeClient({ operations: { 'catalog.read': get } }));
    const history = await screen.findByRole('button', {
      name: 'Inspect Skill history',
      expanded: false,
    });
    await user.click(history);
    expect(
      screen.getByRole('button', { name: 'Close Skill history', expanded: true })
    ).toBeInTheDocument();
  });

  it('loads one chosen curated Skill without selecting a version automatically', async () => {
    const user = userEvent.setup();
    const importSkill = vi.fn().mockResolvedValue({});
    const selectSkill = vi.fn();
    const get = vi.fn<CoreClient['operations']['catalog.read']>().mockResolvedValue(emptyCatalog);
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': get,
          'catalog.skill-import': importSkill,
          'catalog.skill-select': selectSkill,
        },
      })
    );
    const source = await screen.findByRole('textbox', { name: 'Skill source' });
    const load = screen.getByRole('button', { name: 'Load Skill' });
    expect(source).toHaveValue('');
    expect(load).toBeDisabled();
    for (const [label, location] of [
      ['Anthropic Skills', 'https://github.com/anthropics/skills'],
      ['OpenAI Skills', 'https://github.com/openai/skills'],
      ['OpenKit Skills', 'https://github.com/lingkaix/openkit/tree/main/skills'],
    ]) {
      await user.click(screen.getByRole('button', { name: label }));
      expect(source).toHaveValue(location);
      expect(importSkill).not.toHaveBeenCalled();
      expect(selectSkill).not.toHaveBeenCalled();
    }
    await user.type(screen.getAllByRole('textbox', { name: 'Display name' })[0], 'Operations');
    await user.type(screen.getByRole('textbox', { name: 'Skill name in source' }), 'openkit-ops');
    await user.click(load);
    await waitFor(() => expect(importSkill).toHaveBeenCalledTimes(1));
    expect(importSkill).toHaveBeenCalledWith({
      activate: false,
      displayName: 'Operations',
      expectedReadSet: reviewed,
      requestId: expect.any(String),
      source: 'https://github.com/lingkaix/openkit/tree/main/skills',
      sourceSkillName: 'openkit-ops',
      workspaceId: WORKSPACE_A.id,
    });
    expect(selectSkill).not.toHaveBeenCalled();
  });

  it('lists Skill, MCP, and plugin empty states from the selected Workspace catalog', async () => {
    const get = vi
      .fn()
      .mockResolvedValue({ revision: 2, candidates: [], skills: [], mcp: [], plugins: [] });
    renderApp('/catalog', makeClient({ operations: { 'catalog.read': get } }));
    expect(await screen.findByText('No skills yet')).toBeInTheDocument();
    expect(screen.getByText('No MCP servers')).toBeInTheDocument();
    expect(screen.getByText('No plugins')).toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id }));
  });

  it('keeps fresh catalog values empty so placeholders cannot submit', async () => {
    const user = userEvent.setup();
    const importSkill = vi.fn();
    const createMcpConfig = vi.fn();
    const get = vi
      .fn()
      .mockResolvedValue({ revision: 2, candidates: [], skills: [], mcp: [], plugins: [] });
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': get,
          'catalog.skill-import': importSkill,
          'catalog.mcp-create': createMcpConfig,
        },
      })
    );
    expect(await screen.findByRole('button', { name: 'Import SKILL.md' })).toBeDisabled();

    const [skillName, mcpName] = screen.getAllByRole('textbox', { name: 'Display name' });
    expect(skillName).toHaveValue('');
    expect(skillName).toHaveAttribute('placeholder', 'Team guidelines');
    const candidateSummary = screen.getByRole('textbox', { name: 'Candidate summary' });
    expect(candidateSummary).toHaveValue('');
    expect(candidateSummary).toHaveAttribute('placeholder', 'Clarify the rollback section.');
    const skillFile = screen.getByLabelText('Skill markdown file');
    expect(skillFile).toBeDisabled();
    const skippedImport = new File(['# Hello\n'], 'SKILL.md', { type: 'text/markdown' });
    await act(async () => {
      fireEvent.change(skillFile, { target: { files: [skippedImport] } });
      await skippedImport.arrayBuffer();
    });
    expect(importSkill).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Import Skill folder' })).toBeDisabled();
    const skillFolder = screen.getByLabelText('Skill folder files');
    expect(skillFolder).toBeDisabled();
    const skippedFolder = catalogRelativeFile('# Hello\n', 'repo-guidelines/SKILL.md');
    await act(async () => {
      fireEvent.change(skillFolder, { target: { files: [skippedFolder] } });
      await skippedFolder.arrayBuffer();
    });
    expect(importSkill).not.toHaveBeenCalled();

    const mcpId = screen.getByRole('textbox', { name: 'Id' });
    expect(mcpId).toHaveValue('');
    expect(mcpId).toHaveAttribute('placeholder', 'echo');
    expect(mcpName).toHaveValue('');
    expect(mcpName).toHaveAttribute('placeholder', 'Echo');
    const mcpTools = screen.getByRole('textbox', { name: 'Configured tools' });
    expect(mcpTools).toHaveValue('');
    expect(mcpTools).toHaveAttribute('placeholder', 'echo');
    expect(screen.getByRole('button', { name: 'Add inactive configuration' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Add inactive configuration' }));
    expect(createMcpConfig).not.toHaveBeenCalled();

    const mcpEndpoint = screen.getByRole('textbox', { name: 'Endpoint' });
    expect(mcpEndpoint).toHaveValue('');
    expect(mcpEndpoint).toHaveAttribute('placeholder', 'https://example.invalid/mcp');
    expect(screen.getByRole('button', { name: 'Add inactive configuration' })).toBeDisabled();
    await user.type(mcpId, 'echo');
    await user.type(mcpName, 'Echo');
    await user.type(mcpTools, 'echo');
    expect(screen.getByRole('button', { name: 'Add inactive configuration' })).toBeDisabled();
    await user.type(mcpEndpoint, 'https://example.invalid/mcp');
    expect(screen.getByRole('button', { name: 'Add inactive configuration' })).toBeEnabled();
  });

  it('imports a SKILL.md file through the catalog client', async () => {
    const user = userEvent.setup();
    const importSkill = vi.fn().mockResolvedValue({
      entry: {
        availability: 'available',
        currentDigest: `sha256:${'a'.repeat(64)}`,
        description: null,
        displayName: 'Repo guidelines',
        id: 'repo-guidelines',
      },
      revision: 3,
      version: {
        createdAt: TIMESTAMP_NEW,
        digest: `sha256:${'a'.repeat(64)}`,
        digestFormat: 'openkit-tree-v1',
        entryId: 'repo-guidelines',
        inventory: [],
        publisherVersion: null,
      },
    });
    const get = vi
      .fn<CoreClient['operations']['catalog.read']>()
      .mockResolvedValueOnce(emptyCatalog)
      .mockResolvedValue({
        revision: 3,
        readSet: refreshed,
        candidates: [],
        skills: [
          {
            availability: 'available',
            currentDigest: `sha256:${'a'.repeat(64)}`,
            description: null,
            displayName: 'Repo guidelines',
            id: 'repo-guidelines',
            pinDigest: null,
            versions: [
              {
                contentState: 'retained',
                createdAt: TIMESTAMP_NEW,
                digest: `sha256:${'a'.repeat(64)}`,
              },
            ],
          },
        ],
        mcp: [],
        plugins: [],
      });
    renderApp(
      '/catalog',
      makeClient({ operations: { 'catalog.read': get, 'catalog.skill-import': importSkill } })
    );
    expect(await screen.findByText('Import SKILL.md')).toBeInTheDocument();
    await user.type(
      screen.getAllByRole('textbox', { name: 'Display name' })[0]!,
      'Repo guidelines'
    );
    const file = new File(['# Hello\n'], 'SKILL.md', { type: 'text/markdown' });
    await user.upload(screen.getByLabelText('Skill markdown file'), file);
    await waitFor(() => expect(importSkill).toHaveBeenCalled());
    expect(importSkill.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_A.id);
    expect(importSkill.mock.calls[0]?.[0]).toMatchObject({
      activate: true,
      displayName: 'Repo guidelines',
      expectedReadSet: reviewed,
      tree: [
        expect.objectContaining({
          contentBase64: btoa('# Hello\n'),
          kind: 'file',
          path: 'SKILL.md',
        }),
      ],
    });
  });

  it('binds Skill pointer changes to the exact observed pin and current version', async () => {
    const user = userEvent.setup();
    const currentDigest = `sha256:${'a'.repeat(64)}`;
    const pinDigest = `sha256:${'b'.repeat(64)}`;
    const candidateId = 'cand_00000000-0000-74db-8fec-97e4e6509f7b';
    const pin = vi.fn().mockResolvedValue({});
    const select = vi.fn().mockResolvedValue({});
    const decide = vi.fn().mockResolvedValue({});
    const withdraw = vi.fn().mockResolvedValue({});
    const catalog: WorkspaceCatalogSummary = {
      revision: 7,
      readSet: reviewed,
      skills: [
        {
          availability: 'available',
          currentDigest,
          pinDigest,
          description: null,
          displayName: 'Observed Skill',
          id: 'observed-skill',
          versions: [
            { contentState: 'retained', createdAt: TIMESTAMP_NEW, digest: currentDigest },
            { contentState: 'retained', createdAt: TIMESTAMP_NEW, digest: pinDigest },
          ],
        },
      ],
      candidates: [
        {
          id: candidateId,
          entryId: 'observed-skill',
          baseDigest: currentDigest,
          candidateDigest: pinDigest,
          summary: 'Observed candidate',
          createdAt: TIMESTAMP_NEW,
          disposition: 'proposed',
          decision: null,
          producer: { kind: 'agent', id: 'agent_scout' },
          submitter: null,
        },
      ],
      mcp: [],
      plugins: [],
    };
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': vi.fn().mockResolvedValue(catalog),
          'catalog.skill-pin': pin,
          'catalog.skill-select': select,
          'catalog.skill-candidate-decide': decide,
          'catalog.skill-candidate-withdraw': withdraw,
        },
      })
    );
    await user.click(await screen.findByRole('button', { name: 'Unpin' }));
    await waitFor(() =>
      expect(pin).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_A.id,
          skillId: 'observed-skill',
          digest: null,
          expectedReadSet: reviewed,
          expectedPinDigest: pinDigest,
        })
      )
    );
    await user.click(screen.getByRole('button', { name: /^Use / }));
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_A.id,
          skillId: 'observed-skill',
          digest: pinDigest,
          expectedReadSet: reviewed,
          expectedCurrentDigest: currentDigest,
        })
      )
    );
    await user.click(screen.getByRole('button', { name: 'Withdraw proposal' }));
    await waitFor(() =>
      expect(withdraw).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_A.id,
        candidateId,
        expectedReadSet: reviewed,
        requestId: expect.any(String),
      })
    );
    await user.click(screen.getByRole('button', { name: 'Promote' }));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_A.id,
          candidateId,
          decision: 'promoted',
          expectedReadSet: reviewed,
          expectedCurrentDigest: currentDigest,
        })
      )
    );
  });

  it('binds MCP version selection to the exact observed current digest', async () => {
    const user = userEvent.setup();
    const currentDigest = `sha256:${'a'.repeat(64)}`;
    const nextDigest = `sha256:${'b'.repeat(64)}`;
    const selectMcp = vi.fn().mockResolvedValue({});
    const catalog: WorkspaceCatalogSummary = {
      revision: 7,
      readSet: reviewed,
      candidates: [],
      skills: [],
      plugins: [],
      mcp: [
        {
          availability: 'available',
          allowedTools: ['echo'],
          bindingRevision: 1,
          currentVersionDigest: currentDigest,
          displayName: 'Echo',
          enabled: true,
          id: 'echo',
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
          transportKind: 'http',
          versions: [
            { createdAt: TIMESTAMP_NEW, digest: currentDigest, transportKind: 'http' },
            { createdAt: TIMESTAMP_NEW, digest: nextDigest, transportKind: 'http' },
          ],
        },
      ],
    };
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': vi.fn().mockResolvedValue(catalog),
          'catalog.light-app-list': vi.fn().mockResolvedValue({ revision: 0, entries: [] }),
          'catalog.shared-mcp-list': vi.fn().mockResolvedValue({ revision: 0, items: [] }),
          'catalog.mcp-select': selectMcp,
        },
      })
    );
    const selectVersion = await screen.findByRole('button', { name: 'Select bbbbbbbb' });
    await waitFor(() => expect(selectVersion).toBeEnabled());
    await user.click(selectVersion);
    await waitFor(() =>
      expect(selectMcp).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_A.id,
          mcpId: 'echo',
          digest: nextDigest,
          expectedReadSet: reviewed,
          expectedCurrentDigest: currentDigest,
        })
      )
    );
  });

  it('submits a Skill candidate from an existing catalog entry', async () => {
    const user = userEvent.setup();
    const digest = `sha256:${'a'.repeat(64)}`;
    const submitSkillCandidate = vi.fn().mockResolvedValue({
      candidate: {
        baseDigest: digest,
        candidateDigest: `sha256:${'b'.repeat(64)}`,
        createdAt: TIMESTAMP_NEW,
        disposition: 'proposed',
        entryId: 'repo-guidelines',
        id: 'cand_00000000-0000-74db-8fec-97e4e6509f7b',
        summary: 'Clarify the rollback section.',
      },
      revision: 4,
    });
    const get = vi.fn().mockResolvedValue({
      revision: 3,
      candidates: [],
      skills: [
        {
          availability: 'available',
          currentDigest: digest,
          description: null,
          displayName: 'Repo guidelines',
          id: 'repo-guidelines',
          pinDigest: null,
          versions: [{ createdAt: TIMESTAMP_NEW, digest }],
        },
      ],
      mcp: [],
      plugins: [],
    });
    renderApp(
      '/catalog',
      makeClient({
        operations: { 'catalog.read': get, 'catalog.skill-candidate-submit': submitSkillCandidate },
      })
    );
    expect(await screen.findByRole('button', { name: 'Propose update' })).toBeInTheDocument();
    await user.type(
      screen.getByRole('textbox', { name: 'Candidate summary' }),
      'Clarify the rollback section.'
    );
    await user.click(screen.getByRole('button', { name: 'Propose update' }));
    const file = new File(['# v2\n'], 'SKILL.md', { type: 'text/markdown' });
    await user.upload(screen.getByLabelText('Skill candidate markdown file'), file);
    await waitFor(() => expect(submitSkillCandidate).toHaveBeenCalled());
    expect(submitSkillCandidate.mock.calls[0]?.[0]?.skillId).toBe('repo-guidelines');
    expect(submitSkillCandidate.mock.calls[0]?.[0]).toMatchObject({
      baseDigest: digest,
      summary: 'Clarify the rollback section.',
    });
  });

  it('keeps nested Skill folder bytes and relative paths on import and candidate update', async () => {
    const user = userEvent.setup();
    const digest = `sha256:${'a'.repeat(64)}`;
    const importSkill = vi.fn().mockResolvedValue({
      entry: {
        availability: 'available',
        currentDigest: digest,
        description: null,
        displayName: 'Repo guidelines',
        id: 'repo-guidelines',
      },
      revision: 3,
      version: {
        createdAt: TIMESTAMP_NEW,
        digest,
        digestFormat: 'openkit-tree-v1',
        entryId: 'repo-guidelines',
        inventory: [],
        publisherVersion: null,
      },
    });
    const submitSkillCandidate = vi.fn().mockResolvedValue({
      candidate: {
        baseDigest: digest,
        candidateDigest: `sha256:${'b'.repeat(64)}`,
        createdAt: TIMESTAMP_NEW,
        disposition: 'proposed',
        entryId: 'repo-guidelines',
        id: 'cand_00000000-0000-74db-8fec-97e4e6509f7b',
        summary: 'Clarify the rollback section.',
      },
      revision: 4,
    });
    const skillEntry: WorkspaceCatalogSummary['skills'][number] = {
      availability: 'available',
      currentDigest: digest,
      description: null,
      displayName: 'Repo guidelines',
      id: 'repo-guidelines',
      pinDigest: null,
      versions: [{ contentState: 'retained', createdAt: TIMESTAMP_NEW, digest }],
    };
    const get = vi
      .fn<CoreClient['operations']['catalog.read']>()
      .mockResolvedValueOnce(emptyCatalog)
      .mockResolvedValue({
        revision: 3,
        readSet: refreshed,
        candidates: [],
        skills: [skillEntry],
        mcp: [],
        plugins: [],
      });
    const selectSkillDefault = vi.fn();
    const decideSkillCandidate = vi.fn();
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': get,
          'catalog.skill-import': importSkill,
          'catalog.skill-candidate-submit': submitSkillCandidate,
          'catalog.skill-select': selectSkillDefault,
          'catalog.skill-candidate-decide': decideSkillCandidate,
        },
      })
    );
    expect(await screen.findByLabelText('Skill folder files')).toBeInTheDocument();
    await user.type(
      screen.getAllByRole('textbox', { name: 'Display name' })[0]!,
      'Repo guidelines'
    );
    await user.upload(screen.getByLabelText('Skill folder files'), [
      catalogRelativeFile('# Hello\n', 'repo-guidelines/SKILL.md'),
      catalogRelativeFile('Do not skip rollback.\n', 'repo-guidelines/references/rollback.md'),
    ]);
    await waitFor(() => expect(importSkill).toHaveBeenCalled());
    expect(importSkill.mock.calls[0]?.[0]).toMatchObject({
      activate: true,
      displayName: 'Repo guidelines',
      expectedReadSet: reviewed,
    });
    expect(importSkill.mock.calls[0]?.[0].tree).toEqual([
      {
        contentBase64: btoa('# Hello\n'),
        kind: 'file',
        path: 'SKILL.md',
      },
      {
        kind: 'directory',
        path: 'references',
      },
      {
        contentBase64: btoa('Do not skip rollback.\n'),
        kind: 'file',
        path: 'references/rollback.md',
      },
    ]);

    await user.type(
      screen.getByRole('textbox', { name: 'Candidate summary' }),
      'Clarify the rollback section.'
    );
    await user.click(await screen.findByRole('button', { name: 'Propose folder update' }));
    await user.upload(screen.getByLabelText('Skill candidate folder files'), [
      catalogRelativeFile('# v2\n', 'repo-guidelines/SKILL.md'),
      catalogRelativeFile('Clarify rollback.\n', 'repo-guidelines/references/rollback.md'),
    ]);
    await waitFor(() => expect(submitSkillCandidate).toHaveBeenCalled());
    expect(submitSkillCandidate.mock.calls[0]?.[0]?.skillId).toBe('repo-guidelines');
    expect(submitSkillCandidate.mock.calls[0]?.[0]).toMatchObject({
      baseDigest: digest,
      expectedReadSet: refreshed,
      summary: 'Clarify the rollback section.',
    });
    expect(submitSkillCandidate.mock.calls[0]?.[0]).not.toHaveProperty('activate');
    expect(submitSkillCandidate.mock.calls[0]?.[0].tree).toEqual([
      {
        contentBase64: btoa('# v2\n'),
        kind: 'file',
        path: 'SKILL.md',
      },
      {
        kind: 'directory',
        path: 'references',
      },
      {
        contentBase64: btoa('Clarify rollback.\n'),
        kind: 'file',
        path: 'references/rollback.md',
      },
    ]);
    expect(selectSkillDefault).not.toHaveBeenCalled();
    expect(decideSkillCandidate).not.toHaveBeenCalled();
  });

  it('imports Skill, candidate, and plugin folders after the native chooser clears the live FileList', async () => {
    const user = userEvent.setup();
    const digest = `sha256:${'a'.repeat(64)}`;
    const importSkill = vi.fn().mockResolvedValue({ revision: 3 });
    const submitSkillCandidate = vi.fn().mockResolvedValue({ revision: 4 });
    const importPlugin = vi.fn().mockResolvedValue({ revision: 3 });
    const get = vi.fn().mockResolvedValue({
      revision: 3,
      candidates: [],
      skills: [
        {
          availability: 'available',
          currentDigest: digest,
          description: null,
          displayName: 'Repo guidelines',
          id: 'repo-guidelines',
          pinDigest: null,
          versions: [{ createdAt: TIMESTAMP_NEW, digest }],
        },
      ],
      mcp: [],
      plugins: [],
    });
    renderApp(
      '/catalog',
      makeClient({
        operations: {
          'catalog.read': get,
          'catalog.skill-import': importSkill,
          'catalog.skill-candidate-submit': submitSkillCandidate,
          'catalog.plugin-import': importPlugin,
        },
      })
    );
    const displayNames = await screen.findAllByRole('textbox', { name: 'Display name' });
    await user.type(displayNames[0]!, 'Repo guidelines');
    await user.type(
      screen.getByRole('textbox', { name: 'Candidate summary' }),
      'Clarify the rollback section.'
    );

    const skillFiles = [
      catalogRelativeFile('# Hello\n', 'repo-guidelines/SKILL.md'),
      catalogRelativeFile('Do not skip rollback.\n', 'repo-guidelines/references/rollback.md'),
    ];
    const candidateFiles = [
      catalogRelativeFile('# v2\n', 'repo-guidelines/SKILL.md'),
      catalogRelativeFile('Clarify rollback.\n', 'repo-guidelines/references/rollback.md'),
    ];
    const pluginFiles = [catalogRelativeFile('{"name":"demo"}\n', 'demo-plugin/plugin.json')];
    await changeLiveDirectoryFiles(
      screen.getByLabelText('Skill folder files') as HTMLInputElement,
      skillFiles
    );
    await user.click(screen.getByRole('button', { name: 'Propose folder update' }));
    await changeLiveDirectoryFiles(
      screen.getByLabelText('Skill candidate folder files') as HTMLInputElement,
      candidateFiles
    );
    await changeLiveDirectoryFiles(
      screen.getByLabelText('Plugin package files') as HTMLInputElement,
      pluginFiles
    );

    expect(importSkill).toHaveBeenCalled();
    expect(importSkill.mock.calls[0]?.[0].tree).toEqual([
      {
        contentBase64: btoa('# Hello\n'),
        kind: 'file',
        path: 'SKILL.md',
      },
      {
        kind: 'directory',
        path: 'references',
      },
      {
        contentBase64: btoa('Do not skip rollback.\n'),
        kind: 'file',
        path: 'references/rollback.md',
      },
    ]);
    expect(submitSkillCandidate).toHaveBeenCalled();
    expect(submitSkillCandidate.mock.calls[0]?.[0].tree).toEqual([
      {
        contentBase64: btoa('# v2\n'),
        kind: 'file',
        path: 'SKILL.md',
      },
      {
        kind: 'directory',
        path: 'references',
      },
      {
        contentBase64: btoa('Clarify rollback.\n'),
        kind: 'file',
        path: 'references/rollback.md',
      },
    ]);
    expect(submitSkillCandidate.mock.calls[0]?.[0]).not.toHaveProperty('activate');
    expect(importPlugin).toHaveBeenCalled();
    expect(importPlugin.mock.calls[0]?.[0].tree).toEqual([
      {
        contentBase64: btoa('{"name":"demo"}\n'),
        kind: 'file',
        path: 'plugin.json',
      },
    ]);
  });

  it('disables catalog writes while disconnected', async () => {
    const client = makeClient({
      core: { meta: vi.fn().mockRejectedValue(new Error('down')) },
    });
    renderApp('/catalog', client);
    expect(await screen.findByRole('button', { name: 'Import SKILL.md' })).toBeDisabled();
    expect(await screen.findByText('Catalog may be stale')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import Skill folder' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add inactive configuration' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Import plugin package' })).toBeDisabled();
  });

  it('preserves allowed tools on enable and saves explicit human tool-rule edits', async () => {
    const user = userEvent.setup();
    const digest = `sha256:${'c'.repeat(64)}`;
    const updateMcpBinding = vi.fn().mockResolvedValue({ revision: 4 });
    const catalog: WorkspaceCatalogSummary = {
      revision: 3,
      readSet: reviewed,
      candidates: [],
      skills: [],
      mcp: [
        {
          availability: 'available',
          allowedTools: ['echo'],
          bindingRevision: 2,
          currentVersionDigest: digest,
          displayName: 'Echo',
          enabled: false,
          id: 'echo',
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
          transportKind: 'http',
          versions: [{ createdAt: TIMESTAMP_NEW, digest, transportKind: 'http' }],
        },
      ],
      plugins: [],
    };
    const get = vi.fn<CoreClient['operations']['catalog.read']>().mockResolvedValue(catalog);
    renderApp(
      '/catalog',
      makeClient({ operations: { 'catalog.read': get, 'catalog.mcp-binding': updateMcpBinding } })
    );
    expect(await screen.findByRole('button', { name: 'Enable' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(updateMcpBinding).toHaveBeenCalled());
    expect(updateMcpBinding.mock.calls[0]?.[0]).toMatchObject({
      allowedTools: ['echo'],
      enabled: true,
      expectedReadSet: reviewed,
    });
    const allowed = screen.getByRole('textbox', { name: 'Echo configured tools' });
    expect(allowed).toHaveValue('echo');
    await user.clear(allowed);
    await user.type(allowed, 'read, send');
    await user.click(screen.getByRole('button', { name: 'Save Echo configured tools' }));
    await waitFor(() => expect(updateMcpBinding).toHaveBeenCalledTimes(2));
    expect(updateMcpBinding.mock.calls[1]?.[0]).toMatchObject({
      workspaceId: WORKSPACE_A.id,
      mcpId: 'echo',
      allowedTools: ['read', 'send'],
      enabled: false,
      bindingRevision: 2,
      expectedReadSet: reviewed,
      schemaPolicy: 'tracking',
      timeoutMs: 60_000,
      requestId: expect.any(String),
    });
    await waitFor(() => expect(allowed).toBeEnabled());
    await user.clear(allowed);
    await user.type(allowed, 'read, send');
    updateMcpBinding.mockRejectedValueOnce(new TypeError('Response lost'));
    const save = () => screen.getByRole('button', { name: 'Save Echo configured tools' });
    await user.click(save());
    const unknown = "We don't know if the rules for echo were saved.";
    await screen.findByText(unknown);
    function held() {
      expect(allowed).toHaveValue('read, send');
      expect(save()).toBeDisabled();
      expect(screen.getByText(unknown)).toBeVisible();
      expect(updateMcpBinding).toHaveBeenCalledTimes(3);
    }
    held();
    get.mockRejectedValueOnce(new Error('Current binding unavailable'));
    await lookAgain(user);
    await screen.findByText(/Couldn't check just now/);
    held();
    get.mockResolvedValue({
      ...catalog,
      revision: 4,
      readSet: refreshed,
      mcp: catalog.mcp.map((server) => ({
        ...server,
        bindingRevision: 3,
        allowedTools: ['fresh-read'],
        enabled: true,
      })),
    });
    await lookAgain(user);
    await screen.findByText('Current configured tools: fresh-read');
    held();
    await leaveChange(user);
    const review = await screen.findByRole('region', { name: 'Review configured tools' });
    expect(review).toHaveTextContent('fresh-read');
    expect(review).toHaveTextContent('read, send');
    await user.click(
      within(review).getByRole('button', { name: 'Keep my draft on newer version' })
    );
    expect(allowed).toHaveValue('read, send');
    get.mockResolvedValue({
      ...catalog,
      revision: 5,
      readSet: refreshed,
      mcp: catalog.mcp.map((server) => ({
        ...server,
        bindingRevision: 4,
        allowedTools: ['read', 'send'],
        enabled: true,
      })),
    });
    await user.click(save());
    await waitFor(() => expect(updateMcpBinding).toHaveBeenCalledTimes(4));
    expect(updateMcpBinding.mock.calls[3][0]).toEqual({
      workspaceId: WORKSPACE_A.id,
      mcpId: 'echo',
      allowedTools: ['read', 'send'],
      enabled: true,
      bindingRevision: 3,
      expectedReadSet: refreshed,
      schemaPolicy: 'tracking',
      timeoutMs: 60_000,
      requestId: expect.any(String),
    });
    expect(updateMcpBinding.mock.calls[3][0].requestId).not.toBe(
      updateMcpBinding.mock.calls[2][0].requestId
    );
    updateMcpBinding.mockRejectedValueOnce(
      await coreFailure(403, 'forbidden', 'Deployment administrator required')
    );
    await user.click(screen.getByRole('button', { name: 'Disable' }));
    expect(await screen.findByText("Couldn't update that MCP server.")).toBeVisible();
    expect(allowed).toHaveValue('read, send');
    expect(updateMcpBinding).toHaveBeenCalledTimes(5);
  });
});

describe('Agents roster continued', () => {
  it('queries only the selected Workspace resources and does not project another Workspace roster', async () => {
    const getWorkspaceResources = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
        Promise.resolve({
          knowledge: [],
          skills: [],
          agents: workspaceId === WORKSPACE_A.id ? [AGENT_READY] : [AGENT_WORKING],
          models: [],
        })
      );
    const list = vi.fn().mockResolvedValue({ items: [AGENT_READY, AGENT_WORKING] });
    const client = makeClient({
      operations: {
        'agent.list': list,
        'workspace.list': vi.fn().mockResolvedValue({
          items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
        'workspace.resources': getWorkspaceResources,
      },
    });
    renderApp('/agents', client);

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(screen.queryByText('Scout')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(getWorkspaceResources).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id })
    );
    expect(
      getWorkspaceResources.mock.calls.every(([{ workspaceId }]) => workspaceId === WORKSPACE_A.id)
    ).toBe(true);
    expect(list).not.toHaveBeenCalled();

    // B2 has no Workspace switcher on app pages; the selection changes under the open page.
    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id });
    });

    expect(await screen.findByText('Scout')).toBeInTheDocument();
    expect(screen.queryByText('Ledger')).not.toBeInTheDocument();
    expect(getWorkspaceResources).toHaveBeenCalledWith({ workspaceId: WORKSPACE_B.id });
    expect(list).not.toHaveBeenCalled();
  });

  it('marks readiness stale when disconnected', async () => {
    const client = makeClient({
      core: { meta: vi.fn().mockRejectedValue(new Error('down')) },
      operations: {
        'worker.list': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_A.id,
          items: [workspaceWorker({ stale: false })],
        }),
        'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
      },
    });
    renderApp('/agents', client);
    expect(await screen.findByText('Implement inventory')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Configured agents' })).toHaveTextContent('Ledger');
    await waitFor(
      () => {
        expect(screen.getByText('Readiness may be stale')).toBeInTheDocument();
        expect(screen.getByText('Worker read may be stale')).toBeInTheDocument();
      },
      {
        timeout: 3000,
      }
    );
    expect(screen.queryByText('Setup outdated')).not.toBeInTheDocument();
    const workersRegion = screen.getByRole('region', { name: 'Workers' });
    const agentsRegion = screen.getByRole('region', { name: 'Configured agents' });
    expect(
      within(workersRegion)
        .getByText(/Workers observed/)
        .closest('[data-observed-state]')
    ).toHaveAttribute('data-observed-state', 'fresh');
    expect(
      within(agentsRegion)
        .getByText(/Agents observed/)
        .closest('[data-observed-state]')
    ).toHaveAttribute('data-observed-state', 'fresh');
  });

  it('retains marked worker rows after a failed worker refresh', async () => {
    const user = userEvent.setup();
    const listWorkers = vi
      .fn()
      .mockResolvedValueOnce({
        workspaceId: WORKSPACE_A.id,
        items: [workspaceWorker({ stale: false })],
      })
      .mockRejectedValueOnce(new ApiCallError(500, 'private-worker-canary'));
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': listWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    expect(await screen.findByText('Implement inventory')).toBeInTheDocument();
    const workersRegion = screen.getByRole('region', { name: 'Workers' });
    expect(
      within(workersRegion)
        .getByText(/Workers observed/)
        .closest('[data-observed-state]')
    ).toHaveAttribute('data-observed-state', 'fresh');
    await user.click(screen.getByRole('button', { name: 'Refresh workers' }));

    expect(await screen.findByText(/Couldn't refresh workers/)).toBeInTheDocument();
    expect(screen.getByText('Implement inventory')).toBeInTheDocument();
    expect(
      within(workersRegion)
        .getByText(/Workers observed/)
        .closest('[data-observed-state]')
    ).toHaveAttribute('data-observed-state', 'retained');
    expect(screen.queryByText(/private-worker-canary/)).not.toBeInTheDocument();
  });

  it('retains marked readiness after a failed health refresh', async () => {
    const user = userEvent.setup();
    const refreshHealth = vi.fn().mockRejectedValue(new ApiCallError(500, 'private-health-canary'));
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
          'agent.health-refresh': refreshHealth,
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /refresh health/i }));

    expect(
      await screen.findByText("We don't know if Worker health was refreshed.")
    ).toBeInTheDocument();
    const agentsRegion = screen.getByRole('region', { name: 'Configured agents' });
    expect(within(agentsRegion).getByText('Ledger')).toBeInTheDocument();
    expect(
      within(agentsRegion)
        .getByText(/Agents observed/)
        .closest('[data-observed-state]')
    ).toHaveAttribute('data-observed-state', 'retained');
    expect(screen.queryByText(/private-health-canary/)).not.toBeInTheDocument();
  });

  it.each([401, 403])(
    'hides retained Workers and agents after a %s read denial',
    async (status) => {
      const listWorkers = vi
        .fn()
        .mockResolvedValueOnce({
          workspaceId: WORKSPACE_A.id,
          items: [workspaceWorker({ stale: false })],
        })
        .mockRejectedValueOnce(new ApiCallError(status, 'private-worker-denial'));
      const getWorkspaceResources = vi
        .fn()
        .mockResolvedValueOnce({ knowledge: [], skills: [], agents: [AGENT_READY], models: [] })
        .mockRejectedValueOnce(new ApiCallError(status, 'private-agent-denial'));
      const queryClient = renderApp(
        '/agents',
        makeClient({
          operations: {
            'worker.list': listWorkers,
            'workspace.resources': getWorkspaceResources,
          },
        })
      );
      const workers = await screen.findByRole('region', { name: 'Workers' });
      const catalog = screen.getByRole('region', { name: 'Configured agents' });
      expect(await within(workers).findByText('Implement inventory')).toBeInTheDocument();
      expect(await within(catalog).findByText('Ledger')).toBeInTheDocument();

      await act(async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: workspaceKeys.workers(WORKSPACE_A.id),
            exact: true,
          }),
          queryClient.invalidateQueries({
            queryKey: workspaceKeys.agents(WORKSPACE_A.id),
            exact: true,
          }),
        ]);
      });

      expect(await within(workers).findByText(/Access denied/)).toBeInTheDocument();
      expect(await within(catalog).findByText(/Access denied/)).toBeInTheDocument();
      expect(within(workers).queryByText('Implement inventory')).not.toBeInTheDocument();
      expect(within(catalog).queryByText('Ledger')).not.toBeInTheDocument();
      expect(within(workers).queryByText(/Observed at/)).not.toBeInTheDocument();
      expect(within(catalog).queryByText(/Observed at/)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/private-worker-denial|private-agent-denial/)
      ).not.toBeInTheDocument();
    }
  );

  it.each(['on time', 'after Look again', 'during Look again'])(
    'reads Worker health again when the answer comes %s',
    async (when) => {
      const user = userEvent.setup();
      const old = { items: [AGENT_READY] };
      const list = vi.fn().mockResolvedValue(old);
      const answer = deferred<unknown>();
      const refresh = vi.fn().mockReturnValue(answer.promise);
      renderApp(
        '/agents',
        makeClient({ operations: { 'agent.list': list, 'agent.health-refresh': refresh } })
      );
      await screen.findByText('Ledger');
      const control = () => screen.getByRole('button', { name: /refresh health/i });
      const notice = "We don't know if Worker health was refreshed.";
      const look = deferred<typeof old>();
      if (when === 'on time') await user.click(control());
      else {
        await pressPastDeadline(control());
        await screen.findByText(notice);
        const before = list.mock.calls.length;
        list.mockReturnValueOnce(look.promise);
        await lookAgain(user);
        await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
        if (when === 'after Look again') {
          await act(async () => look.resolve(old));
          await screen.findByText(
            'The list is up to date now. Check whether your change is there.'
          );
        }
      }
      const beforeAnswer = list.mock.calls.length;
      const pending = deferred<never>();
      list.mockReturnValue(pending.promise);
      await act(async () => answer.resolve({ items: [] }));
      if (when === 'during Look again') await act(async () => look.resolve(old));
      await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(beforeAnswer));
      const held = () => {
        expect(screen.queryByText(notice)).toBeNull();
        expect(screen.getByText('Ledger')).toBeVisible();
        expect(control()).toBeDisabled();
        expect(refresh).toHaveBeenCalledTimes(1);
      };
      held();
      await act(async () => pending.reject(new TypeError('Read failed')));
      await screen.findByText(failedResultRead);
      held();
      const failed = list.mock.calls.length;
      list.mockResolvedValue({
        items: [{ ...AGENT_READY, health: { ...AGENT_READY.health, message: 'Rechecked' } }],
      });
      await retryResultRead(user);
      await screen.findByText('Rechecked');
      expect(list.mock.calls.length).toBeGreaterThan(failed);
      expect(screen.queryByText('Healthy')).toBeNull();
      expect(control()).toBeEnabled();
      expect(refresh).toHaveBeenCalledTimes(1);
    }
  );

  it('refreshes health for the selected Workspace then refetches authoritative agents', async () => {
    const user = userEvent.setup();
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [AGENT_READY] })
      .mockResolvedValueOnce({
        items: [{ ...AGENT_READY, health: { ...AGENT_READY.health, message: 'Rechecked' } }],
      });
    const refreshHealth = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/agents',
      makeClient({ operations: { 'agent.list': list, 'agent.health-refresh': refreshHealth } })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(refreshHealth).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /refresh health/i }));

    await waitFor(() =>
      expect(refreshHealth).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE_A.id },
        { requestId: expect.any(String) }
      )
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Rechecked')).toBeInTheDocument();
    expect(refreshHealth).toHaveBeenCalledTimes(1);
  });

  it('reads the exact agent through get when View details opens and shows the authoritative entry', async () => {
    const user = userEvent.setup();
    const get = vi.fn().mockResolvedValue(AGENT_DETAIL);
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'agent.read': get,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    const details = screen.getByText('View details').closest('details') as HTMLElement;
    await user.click(within(details).getByText('View details'));

    await waitFor(() => expect(get).toHaveBeenCalledWith({ agentId: AGENT_READY.id }));
    expect(within(details).getByText(/gpt-authoritative/i)).toBeInTheDocument();
    expect(within(details).getByText(/Authoritative health/i)).toBeInTheDocument();
    expect(within(details).queryByText(/gpt-test/i)).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('shows a retryable View details error without fabricating the failed agent read', async () => {
    const user = userEvent.setup();
    const get = vi
      .fn()
      .mockRejectedValue(new ApiCallError(404, 'Agent not found.', { code: 'not_found' }));
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'agent.read': get,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    const details = screen.getByText('View details').closest('details') as HTMLElement;
    await user.click(within(details).getByText('View details'));

    await waitFor(() => expect(get).toHaveBeenCalledWith({ agentId: AGENT_READY.id }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load|try again/i);
    expect(alert).not.toHaveTextContent('Agent not found.');
    expect(within(details).queryByText(/gpt-test/i)).not.toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: /try again/i })).toBeEnabled();
  });

  it('updates already-open exact agent detail after health refresh', async () => {
    const user = userEvent.setup();
    const refreshedDetail = {
      ...AGENT_DETAIL,
      health: { status: 'ready', message: 'Rechecked detail', checkedAt: TIMESTAMP_NEW },
    };
    const get = vi.fn().mockResolvedValueOnce(AGENT_DETAIL).mockResolvedValueOnce(refreshedDetail);
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [AGENT_READY] })
      .mockResolvedValueOnce({
        items: [{ ...AGENT_READY, health: refreshedDetail.health }],
      });
    const refreshHealth = vi.fn().mockResolvedValue({
      items: [
        {
          agentId: AGENT_READY.id,
          status: refreshedDetail.health.status,
          message: refreshedDetail.health.message,
          checkedAt: refreshedDetail.health.checkedAt,
        },
      ],
    });
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'agent.read': get,
          'agent.list': list,
          'agent.health-refresh': refreshHealth,
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    const details = screen.getByText('View details').closest('details') as HTMLElement;
    await user.click(within(details).getByText('View details'));
    await waitFor(() => expect(get).toHaveBeenCalledWith({ agentId: AGENT_READY.id }));
    expect(within(details).getByText(/Authoritative health/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /refresh health/i }));
    await waitFor(() =>
      expect(refreshHealth).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE_A.id },
        { requestId: expect.any(String) }
      )
    );
    expect(refreshHealth).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls).toEqual([[{ agentId: AGENT_READY.id }], [{ agentId: AGENT_READY.id }]]);
    expect(within(details).getByText(/Rechecked detail/i)).toBeInTheDocument();
    expect(within(details).queryByText(/Authoritative health/i)).not.toBeInTheDocument();
  });

  it('clears or scopes a failed health refresh after Workspace switch without retargeting', async () => {
    const user = userEvent.setup();
    const refreshHealth = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'conflict', 'Health refresh rejected.'));
    renderApp(
      '/agents',
      makeClient({
        core: {},
        operations: {
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
          'agent.health-refresh': refreshHealth,
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /refresh health/i }));
    await waitFor(() =>
      expect(refreshHealth).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE_A.id },
        { requestId: expect.any(String) }
      )
    );
    expect(refreshHealth).toHaveBeenCalledTimes(1);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't refresh/i);
    expect(alert).not.toHaveTextContent('Health refresh rejected.');

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(
        refreshHealth.mock.calls.every((call) => call[0]?.workspaceId === WORKSPACE_A.id)
      ).toBe(true)
    );
    await proveWriteDoesNotRetarget(user, refreshHealth, WORKSPACE_A.id);
    expect(refreshHealth).not.toHaveBeenCalledWith(
      { workspaceId: WORKSPACE_B.id },
      expect.anything()
    );
  });

  it('keeps a failed health refresh retry connection-guarded', async () => {
    const user = userEvent.setup();
    const meta = vi.fn().mockResolvedValue({});
    const refreshHealth = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'conflict', 'Health refresh rejected.'));
    const queryClient = renderApp(
      '/agents',
      makeClient({
        core: { meta },
        operations: {
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
          'agent.health-refresh': refreshHealth,
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /refresh health/i }));
    await waitFor(() =>
      expect(refreshHealth).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE_A.id },
        { requestId: expect.any(String) }
      )
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't refresh/i);
    expect(within(alert).getByRole('button', { name: /try again/i })).toBeEnabled();

    meta.mockRejectedValue(new Error('down'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['core', 'meta'] });
    });
    await waitFor(() => {
      expect(screen.getByText('Readiness may be stale')).toBeInTheDocument();
      expect(screen.getByText('Worker read may be stale')).toBeInTheDocument();
    });
    const retry = within(alert).getByRole('button', { name: /try again/i });
    expect(retry).toBeDisabled();
    await user.click(retry);
    expect(refreshHealth).toHaveBeenCalledTimes(1);
    expect(refreshHealth.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE_A.id }, { requestId: expect.any(String) }],
    ]);
  });
});

describe('Agents actual Workers', () => {
  it('keeps configured catalog labeled separately below actual Workers', async () => {
    const listWorkspaceWorkers = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_A.id,
      items: [workspaceWorker({ participantState: 'closing' })],
    });
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': listWorkspaceWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    expect(await screen.findByText('Implement inventory')).toBeInTheDocument();
    const workers = screen.getByRole('region', { name: 'Workers' });
    const catalog = screen.getByRole('region', { name: 'Configured agents' });
    expect(
      workers.compareDocumentPosition(catalog) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(within(workers).getByText('Implement inventory')).toBeInTheDocument();
    expect(within(catalog).getByText('Ledger')).toBeInTheDocument();
    expect(within(catalog).getByText('Ready')).toBeInTheDocument();
    expect(within(workers).getByText('Closing')).toBeInTheDocument();
    expect(within(workers).getByText(/Last recorded/)).toBeInTheDocument();
    expect(within(workers).queryByText('Running')).not.toBeInTheDocument();
    expect(within(workers).queryByText('Stale')).not.toBeInTheDocument();
    expect(screen.queryByText('Worker read may be stale')).not.toBeInTheDocument();
    expect(listWorkspaceWorkers).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id });
  });

  it('keeps catalog-only supply when the Worker read returns no rows', async () => {
    renderApp(
      '/agents',
      makeClient({
        operations: { 'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }) },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    expect(screen.getByText('No current workers')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Configured agents' })).toHaveTextContent('Ledger');
    expect(screen.queryByRole('link', { name: /open conversation/i })).not.toBeInTheDocument();
  });

  it('does not report an absent selected Workspace as a successful empty Worker read', async () => {
    const listWorkspaceWorkers = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_A.id,
      items: [],
    });
    renderApp(
      '/agents',
      makeClient({
        core: {},
        operations: {
          'worker.list': listWorkspaceWorkers,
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
        },
      })
    );

    expect(
      await screen.findByText('Select a Workspace to see current workers.')
    ).toBeInTheDocument();
    expect(screen.queryByText('No current workers')).not.toBeInTheDocument();
    expect(listWorkspaceWorkers).not.toHaveBeenCalled();
  });

  it('keeps two Workers of one Agent distinct by Thread with exact Goal assignment and conversation link', async () => {
    const user = userEvent.setup();
    const listWorkspaceWorkers = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_A.id,
      items: [
        workspaceWorker({
          threadId: 'th_00000000-0000-71df-8935-a802c1b80094',
          threadTitle: 'Alpha thread',
          work: {
            kind: 'goal',
            turnId: 'tu_00000000-0000-7413-b5a2-56c5fc6d1dcc',
            goalId: 'goal_alpha',
            taskId: 'task_alpha',
          },
        }),
        workspaceWorker({
          threadId: 'th_00000000-0000-7604-a755-bde28ca74914',
          threadTitle: 'Beta thread',
          turnOccupied: false,
          work: { kind: 'none' },
          lastUsedModel: { kind: 'unavailable' },
        }),
      ],
    });
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': listWorkspaceWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    const workers = await screen.findByRole('region', { name: 'Workers' });
    expect(await within(workers).findByText('Alpha thread')).toBeInTheDocument();
    expect(within(workers).getByText('Beta thread')).toBeInTheDocument();
    expect(within(workers).getByText('Goal goal_alpha · Task task_alpha')).toBeInTheDocument();
    expect(within(workers).getByText('No current assignment')).toBeInTheDocument();
    expect(
      within(workers).getByRole('link', { name: 'Open conversation Alpha thread' })
    ).toHaveAttribute('href', `/w/${WORKSPACE_A.id}/t/th_00000000-0000-71df-8935-a802c1b80094`);
    expect(
      within(workers).getByRole('link', { name: 'Open conversation Beta thread' })
    ).toHaveAttribute('href', `/w/${WORKSPACE_A.id}/t/th_00000000-0000-7604-a755-bde28ca74914`);
    const idleDetails = within(workers)
      .getAllByText('View details')[1]
      ?.closest('details') as HTMLElement;
    await user.click(within(idleDetails).getByText('View details'));
    expect(within(idleDetails).getByText('Last-used model').closest('div')).toHaveTextContent(
      'Unavailable'
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('keeps a Worker visible after it leaves the configured catalog, including long agent and Thread names', async () => {
    const longTitle =
      'Very long Thread title that must wrap inside the existing Agents layout without overlapping refresh actions';
    const longAgent = 'FormerConfiguredAgentWithAnExceptionallyLongDisplayName';
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': vi.fn().mockResolvedValue({
            workspaceId: WORKSPACE_A.id,
            items: [
              workspaceWorker({
                agentId: 'agent_retired',
                agentName: longAgent,
                threadTitle: longTitle,
              }),
            ],
          }),
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    const workers = await screen.findByRole('region', { name: 'Workers' });
    expect(await within(workers).findByText(longAgent)).toBeInTheDocument();
    expect(within(workers).getByText(longTitle)).toBeInTheDocument();
    expect(within(workers).queryByText('Ledger')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Configured agents' })).toHaveTextContent('Ledger');
  });

  it('shows package preference, last-used Restricted or Unavailable, and bounded policy details without joining catalog models', async () => {
    const user = userEvent.setup();
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': vi.fn().mockResolvedValue({
            workspaceId: WORKSPACE_A.id,
            items: [
              workspaceWorker({
                lastUsedModel: { kind: 'restricted' },
                packageDetails: {
                  kind: 'available',
                  preferredLogicalModelId: 'openai/gpt-preferred',
                  mcpServers: [
                    {
                      id: 'github',
                      allowedTools: ['list_issues'],
                    },
                  ],
                  filesystem: { default: 'deny', enforcement: 'openshell', ruleCount: 1 },
                  network: { default: null, enforcement: null, ruleCount: 2 },
                  process: null,
                },
              }),
            ],
          }),
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    const workers = await screen.findByRole('region', { name: 'Workers' });
    const details = (await within(workers).findByText('View details')).closest(
      'details'
    ) as HTMLElement;
    await user.click(within(details).getByText('View details'));
    expect(within(details).getByText('openai/gpt-preferred')).toBeInTheDocument();
    expect(within(details).getByText('Restricted')).toBeInTheDocument();
    expect(within(details).queryByText('gpt-test')).not.toBeInTheDocument();
    await user.click(within(details).getByText('MCP and tool policy'));
    expect(within(details).getByText('github')).toBeInTheDocument();
    expect(within(details).getByText(/list_issues/)).toBeInTheDocument();
    await user.click(within(details).getByText('Policy summary'));
    expect(
      within(details).getByText(/Filesystem: default deny, enforcement openshell, 1 rule/)
    ).toBeInTheDocument();
    expect(
      within(details).getByText(/Network: default Not reported, enforcement Not reported, 2 rules/)
    ).toBeInTheDocument();
    expect(within(details).getByText('Process: Not recorded')).toBeInTheDocument();
    expect(within(details).queryByText(/Process: Unavailable/)).not.toBeInTheDocument();
  });

  it('does not treat a failed Worker read as an empty success and keeps the catalog', async () => {
    const listWorkspaceWorkers = vi
      .fn()
      .mockRejectedValue(new ApiCallError(500, 'Private worker dump.', { code: 'failed' }));
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': listWorkspaceWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
        },
      })
    );

    expect(await screen.findByText('Ledger')).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load workers/i);
    expect(alert).not.toHaveTextContent('Private worker dump.');
    expect(screen.queryByText('No current workers')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Configured agents' })).toHaveTextContent('Ledger');
  });

  it('refreshes the Worker read without refreshing catalog health', async () => {
    const user = userEvent.setup();
    const listWorkspaceWorkers = vi
      .fn()
      .mockResolvedValueOnce({
        workspaceId: WORKSPACE_A.id,
        items: [workspaceWorker()],
      })
      .mockResolvedValueOnce({
        workspaceId: WORKSPACE_A.id,
        items: [workspaceWorker({ turnOccupied: false, work: { kind: 'none' } })],
      });
    const refreshHealth = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/agents',
      makeClient({
        operations: {
          'worker.list': listWorkspaceWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
          'agent.health-refresh': refreshHealth,
        },
      })
    );

    expect(await screen.findByText('Running')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /refresh workers/i }));
    await waitFor(() => expect(listWorkspaceWorkers).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Claimed')).toBeInTheDocument();
    expect(refreshHealth).not.toHaveBeenCalled();
  });

  it('queries Workers only for the selected Workspace and replaces the previous Workspace rows', async () => {
    const listWorkspaceWorkers = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({
          workspaceId,
          items:
            workspaceId === WORKSPACE_A.id
              ? [
                  workspaceWorker({
                    threadTitle: 'Visible A thread',
                    threadId: 'th_00000000-0000-7279-b079-f44dc2908dec',
                  }),
                ]
              : [
                  workspaceWorker({
                    threadTitle: 'Visible B thread',
                    threadId: 'th_00000000-0000-708c-baf6-3651003cdbd1',
                    agentName: 'Scout',
                  }),
                ],
        })
      );
    renderApp(
      '/agents',
      makeClient({
        core: {},
        operations: {
          'worker.list': listWorkspaceWorkers,
          'agent.list': vi.fn().mockResolvedValue({ items: [AGENT_READY] }),
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    expect(await screen.findByText('Visible A thread')).toBeInTheDocument();
    expect(screen.queryByText('Visible B thread')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(listWorkspaceWorkers).toHaveBeenCalledWith({ workspaceId: WORKSPACE_A.id })
    );

    // B2 has no Workspace switcher on app pages; the selection changes under the open page.
    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id });
    });

    expect(await screen.findByText('Visible B thread')).toBeInTheDocument();
    expect(screen.queryByText('Visible A thread')).not.toBeInTheDocument();
    expect(listWorkspaceWorkers).toHaveBeenCalledWith({ workspaceId: WORKSPACE_B.id });
    expect(
      listWorkspaceWorkers.mock.calls.every(
        ([input]) => input.workspaceId === WORKSPACE_A.id || input.workspaceId === WORKSPACE_B.id
      )
    ).toBe(true);
  });
});

describe('Knowledge (board 14)', () => {
  it('stops cancelled draft input before it can edit the next focused field', async () => {
    const cancellation = new AbortController();
    const user = setupKnowledgeUser(cancellation.signal);
    render(<input aria-label="Next draft" defaultValue="Untouched draft" />);
    const nextDraft = screen.getByRole('textbox', { name: 'Next draft' });
    await user.click(nextDraft);

    cancellation.abort(new Error('Draft test timed out'));
    await expect(user.keyboard('Late draft bytes')).rejects.toThrow('Draft test timed out');
    expect(nextDraft).toHaveValue('Untouched draft');
  });

  it('lists knowledge entries', async () => {
    const client = makeClient({
      core: {
        'knowledge.notebook.list': vi.fn().mockResolvedValue({
          knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
          notebookRevision: 'notebook-fixture-revision',
          pages: [KNOWLEDGE_LIST_PAGE],
        }),
      },
    });
    renderApp('/knowledge', client);
    expect(await screen.findByText('Write in English; keep answers concise')).toBeInTheDocument();
  });

  it('shows the empty state when there are no entries', async () => {
    renderApp('/knowledge', makeClient());
    expect(await screen.findByText(/No notebook pages yet/i)).toBeInTheDocument();
  });

  it('returns focus to Add knowledge when the new page form is cancelled', async () => {
    const user = userEvent.setup();
    renderApp('/knowledge', makeClient());
    const add = await screen.findByRole('button', { name: 'Add knowledge' });
    await user.click(add);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(add).toHaveFocus();
  });

  it('returns focus to Edit when page editing is cancelled', async () => {
    const user = userEvent.setup();
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
        },
      })
    );
    const edit = await screen.findByRole('button', {
      name: 'Edit Write in English; keep answers concise',
    });
    await user.click(edit);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(edit).toHaveFocus();
  });

  it('creates a knowledge entry from the add form', async () => {
    const user = userEvent.setup();
    const createKnowledge = vi.fn().mockResolvedValue(KNOWLEDGE_ENTRY);
    const client = makeClient({ core: { 'knowledge.notebook.create': createKnowledge } });
    renderApp('/knowledge', client);
    await screen.findByText(/No notebook pages yet/i);
    await user.click(screen.getByRole('button', { name: /Add knowledge/i }));
    await user.click(screen.getByRole('textbox', { name: 'Title' }));
    await user.paste('Prefer concise memos');
    await user.click(screen.getByRole('textbox', { name: 'Content' }));
    await user.paste('Keep it short.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(createKnowledge).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          path: expect.stringMatching(/^notes\/.+\.md$/),
          summary: expect.stringMatching(/^Create notes\/.+\.md$/),
          content: expect.stringContaining('title: Prefer concise memos'),
        })
      )
    );
    expect(createKnowledge.mock.calls[0]?.[0]?.content).toContain('Keep it short.');
  });

  it('disables save when disconnected', async () => {
    const client = makeClient({
      core: { meta: vi.fn().mockRejectedValue(new Error('down')) },
    });
    renderApp('/knowledge', client);
    await waitFor(
      () => expect(screen.getByRole('button', { name: /Add knowledge/i })).toBeDisabled(),
      {
        timeout: 3000,
      }
    );
  });

  it('keeps a sent edit until the person leaves it, and only then lets it be discarded', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const update = vi.fn(() => pending.promise);
    renderApp(
      '/knowledge',
      makeClient({
        operations: {
          'knowledge.notebook.list': async () => ({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
          'knowledge.notebook.update': update,
        },
      })
    );
    const open = await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` });
    await user.click(open);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' revised');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeDisabled();
    await act(async () => pending.reject(new TypeError('Reply lost')));
    await screen.findByText(unknownOutcome.pageEdit(KNOWLEDGE_LIST_PAGE.path));
    const title = screen.getByRole('textbox', { name: 'Title' });
    expect(title).toHaveValue(`${KNOWLEDGE_ENTRY.title} revised`);
    expect(title).toBeDisabled();
    expect(cancel).toBeDisabled();
    await leaveChange(user);
    expect(title).toBeEnabled();
    expect(title).toHaveValue(`${KNOWLEDGE_ENTRY.title} revised`);
    await user.click(cancel);
    expect(update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue(KNOWLEDGE_ENTRY.title);
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  // A-web-late-answer-D1
  it('keeps a page editor open that was opened again before the earlier edit arrives', async () => {
    const user = userEvent.setup();
    const late = deferred<unknown>();
    let saved = false;
    const list = vi.fn(async () => ({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: saved ? 'opaque-base-two' : 'opaque-base-one',
      pages: [saved ? UPDATED_KNOWLEDGE_LIST_PAGE : KNOWLEDGE_LIST_PAGE],
    }));
    const update = vi.fn().mockReturnValue(late.promise);
    renderApp(
      '/knowledge',
      makeClient({
        operations: { 'knowledge.notebook.list': list, 'knowledge.notebook.update': update },
      })
    );
    const open = await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` });
    await user.click(open);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' revised');
    await pressPastDeadline(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(unknownOutcome.pageEdit(KNOWLEDGE_LIST_PAGE.path));
    await leaveChange(user);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    expect(screen.getByRole('textbox', { name: 'Title' })).toBeEnabled();
    const before = list.mock.calls.length;
    saved = true;
    await act(async () =>
      late.resolve({ ...UPDATED_KNOWLEDGE_ENTRY, notebookRevision: 'opaque-base-two' })
    );
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.getByRole('textbox', { name: 'Title' })).toBeVisible();
    expect(update).toHaveBeenCalledOnce();
  });

  it('asks before saving over a newer page and keeps the other writer’s body', async () => {
    const user = userEvent.setup();
    const listKnowledge = vi.fn().mockResolvedValue({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'opaque-base-one',
      pages: [KNOWLEDGE_LIST_PAGE],
    });
    const updateKnowledge = vi.fn().mockResolvedValue(UPDATED_KNOWLEDGE_ENTRY);
    const queryClient = renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': listKnowledge,
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );
    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    await user.clear(title);
    await user.type(title, 'My pending exact edit');
    listKnowledge.mockResolvedValue({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'opaque-base-two',
      pages: [
        {
          ...KNOWLEDGE_LIST_PAGE,
          content: patchKnowledgePageTitleBody({
            path: KNOWLEDGE_LIST_PAGE.path,
            content: KNOWLEDGE_LIST_PAGE.content,
            body: 'Another writer changed this page.',
          }),
        },
      ],
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['knowledge', WORKSPACE_A.id] });
    });
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('My pending exact edit');
    const keep = await screen.findByRole('button', { name: 'Keep my draft on newer version' });
    expect(updateKnowledge).not.toHaveBeenCalled();
    await user.click(keep);
    expect(updateKnowledge).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(updateKnowledge).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_A.id,
          baseRevision: 'opaque-base-two',
          summary: `Edit ${KNOWLEDGE_LIST_PAGE.path}`,
          changes: [
            expect.objectContaining({
              path: KNOWLEDGE_LIST_PAGE.path,
              content: expect.stringContaining('title: My pending exact edit'),
            }),
          ],
        })
      )
    );
    expect(updateKnowledge).toHaveBeenCalledTimes(1);
    expect(updateKnowledge.mock.calls[0]?.[0].changes[0].content).toContain(
      'Another writer changed this page.'
    );
  });

  it('edits exact server bytes, submits only changed non-empty fields, and waits for the authoritative refetch', async () => {
    const user = userEvent.setup();
    const authoritativeRead = deferred<{
      knowledgeBaseId: string;
      notebookRevision: string;
      pages: (typeof KNOWLEDGE_LIST_PAGE)[];
    }>();
    const listKnowledge = vi
      .fn()
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [KNOWLEDGE_LIST_PAGE],
      })
      .mockReturnValueOnce(authoritativeRead.promise);
    const updateKnowledge = vi.fn().mockResolvedValue({
      ...KNOWLEDGE_ENTRY,
      title: 'Mutation response must not become visible',
    });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': listKnowledge,
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    const content = screen.getByRole('textbox', { name: 'Content' });
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(title).toHaveValue(KNOWLEDGE_ENTRY.title);
    expect(content).toHaveValue(KNOWLEDGE_ENTRY.content);
    expect(save).toBeDisabled();

    await user.clear(title);
    await user.click(title);
    await user.paste('   ');
    expect(save).toBeDisabled();
    await user.clear(title);
    await user.click(title);
    await user.paste('Prefer concise release notes');
    await user.click(save);

    await waitFor(() =>
      expect(updateKnowledge).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        requestId: expect.any(String),
        baseRevision: 'notebook-fixture-revision',
        summary: `Edit ${KNOWLEDGE_LIST_PAGE.path}`,
        changes: [
          {
            path: KNOWLEDGE_LIST_PAGE.path,
            content: patchKnowledgePageTitleBody({
              path: KNOWLEDGE_LIST_PAGE.path,
              content: KNOWLEDGE_LIST_PAGE.content,
              title: 'Prefer concise release notes',
            }),
          },
        ],
      })
    );
    await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(2));
    expect(screen.getByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(screen.queryByText('Mutation response must not become visible')).not.toBeInTheDocument();

    authoritativeRead.resolve({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages: [UPDATED_KNOWLEDGE_LIST_PAGE],
    });
    expect(await screen.findByText(UPDATED_KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(screen.getByText(UPDATED_KNOWLEDGE_ENTRY.content)).toBeInTheDocument();
  });

  it('preserves authoritative whitespace and submits only the field the user changed', async () => {
    const user = userEvent.setup();
    const entryPage = knowledgeNotebookPageFixture({
      id: KNOWLEDGE_LIST_PAGE.id,
      title: '  Exact server title  ',
      body: '  Exact server content  ',
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
      path: KNOWLEDGE_LIST_PAGE.path,
      contentDigest: KNOWLEDGE_LIST_PAGE.contentDigest,
    });
    const updateKnowledge = vi.fn().mockResolvedValue({ outcome: 'published' });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [entryPage],
          }),
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: /Edit Exact server title/i }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    const content = screen.getByRole('textbox', { name: 'Content' });
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(title).toHaveValue(entryPage.title);
    expect(content).toHaveValue(entryPage.body);
    expect(save).toBeDisabled();

    await user.clear(content);
    await user.click(content);
    await user.paste('Changed server content');
    await user.click(save);
    await waitFor(() =>
      expect(updateKnowledge).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        requestId: expect.any(String),
        baseRevision: 'notebook-fixture-revision',
        summary: `Edit ${entryPage.path}`,
        changes: [
          {
            path: entryPage.path,
            content: patchKnowledgePageTitleBody({
              path: entryPage.path,
              content: entryPage.content,
              body: 'Changed server content',
            }),
          },
        ],
      })
    );
  });

  it('keeps line breaks, lists, fenced code, indented code blocks, trailing blank lines, and untouched YAML byte-identical when editing one word of a Knowledge page', async () => {
    const user = userEvent.setup();
    const initialBody = [
      '    indented-code --check',
      '',
      '# Release checklist',
      '',
      '1. Run build',
      '2. Run tests',
      '',
      '```sh',
      'make',
      'make test',
      '```',
      '',
      '',
    ].join('\n');
    const entryPage = knowledgeNotebookPageFixture({
      id: KNOWLEDGE_LIST_PAGE.id,
      title: 'Release checklist',
      body: initialBody,
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
      path: KNOWLEDGE_LIST_PAGE.path,
      extraFrontmatterLine: 'custom: {preserved: [one, two]}',
    });
    const expectedContent = entryPage.content.replace(
      '# Release checklist',
      '# New Release checklist'
    );
    const updateKnowledge = vi.fn().mockResolvedValue({ outcome: 'published' });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [entryPage],
          }),
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Edit Release checklist' }));
    const content = screen.getByRole('textbox', { name: 'Content' });
    expect(content).toBeInstanceOf(HTMLTextAreaElement);

    const textarea = content as HTMLTextAreaElement;
    const insertAt = textarea.value.indexOf('Release checklist');
    textarea.focus();
    textarea.setSelectionRange(insertAt, insertAt);
    await user.keyboard('New ');

    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(updateKnowledge).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_A.id,
        requestId: expect.any(String),
        baseRevision: 'notebook-fixture-revision',
        summary: `Edit ${entryPage.path}`,
        changes: [
          {
            path: entryPage.path,
            content: expectedContent,
          },
        ],
      })
    );
  });

  it('lets an authorized user archive a page by selecting its state', async () => {
    const user = userEvent.setup();
    const listKnowledge = vi.fn().mockResolvedValue({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages: [KNOWLEDGE_LIST_PAGE],
    });
    const updateKnowledge = vi.fn().mockResolvedValue({ outcome: 'published' });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': listKnowledge,
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(screen.getByText('State: stable')).toBeInTheDocument();
    expect(save).toBeDisabled();

    await selectListedOption(
      user,
      document.body,
      'Page state',
      'Deprecated — kept, not retrieved by default'
    );
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() =>
      expect(updateKnowledge).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_A.id,
        requestId: expect.any(String),
        baseRevision: 'notebook-fixture-revision',
        summary: `Edit ${KNOWLEDGE_LIST_PAGE.path}`,
        changes: [
          {
            path: KNOWLEDGE_LIST_PAGE.path,
            content: patchKnowledgePageTitleBody({
              path: KNOWLEDGE_LIST_PAGE.path,
              content: KNOWLEDGE_LIST_PAGE.content,
              state: 'deprecated',
            }),
          },
        ],
      })
    );
    const deprecated = updateKnowledge.mock.calls[0]?.[0]?.changes[0]?.content;
    expect(deprecated).toContain('status: deprecated');
    expect(deprecated).not.toContain('openkit_status:');
  });

  it('lets an authorized user create a draft page from the add form', async () => {
    const user = userEvent.setup();
    const createKnowledge = vi.fn().mockResolvedValue(KNOWLEDGE_ENTRY);
    renderApp('/knowledge', makeClient({ core: { 'knowledge.notebook.create': createKnowledge } }));
    await screen.findByText(/No notebook pages yet/i);
    await user.click(screen.getByRole('button', { name: /Add knowledge/i }));
    await user.click(screen.getByRole('textbox', { name: 'Title' }));
    await user.paste('Unfinished note');
    await user.click(screen.getByRole('textbox', { name: 'Content' }));
    await user.paste('Still in progress.');
    await selectListedOption(user, document.body, 'Page state', 'Draft — not retrieved by default');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(createKnowledge).toHaveBeenCalled());
    const content = createKnowledge.mock.calls[0]?.[0]?.content;
    expect(content).toContain('status: draft');
    expect(content).not.toContain('openkit_status:');
  });

  it('keeps update intent and cached bytes until a failed authoritative refetch is retried', async () => {
    const user = userEvent.setup();
    const mutationResponse = {
      ...KNOWLEDGE_ENTRY,
      notebookRevision: 'updated-notebook',
      title: 'Mutation response is not display authority',
      content: 'Mutation response content',
    };
    const listKnowledge = vi
      .fn()
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [KNOWLEDGE_LIST_PAGE],
      })
      .mockRejectedValueOnce(new Error('authoritative read failed'))
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: mutationResponse.notebookRevision,
        pages: [UPDATED_KNOWLEDGE_LIST_PAGE],
      });
    const updateKnowledge = vi.fn().mockResolvedValue(mutationResponse);
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': listKnowledge,
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    const content = screen.getByRole('textbox', { name: 'Content' });
    await user.clear(content);
    await user.click(content);
    await user.paste('Unsaved local content');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(2));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load knowledge.");
    expect(screen.getByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(screen.getByText(KNOWLEDGE_ENTRY.content, { selector: 'p' })).toBeInTheDocument();
    expect(screen.queryByText(mutationResponse.title)).not.toBeInTheDocument();
    expect(screen.queryByText(mutationResponse.content)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Content' })).toHaveValue('Unsaved local content');
    expect(updateKnowledge).toHaveBeenCalledTimes(1);

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(3));
    expect(updateKnowledge).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(UPDATED_KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(screen.getByText(UPDATED_KNOWLEDGE_ENTRY.content)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Content' })).not.toBeInTheDocument();
  });

  it('requires a fresh removal decision when a save changes the page under the open dialog', async () => {
    const user = userEvent.setup();
    const saving = deferred<unknown>();
    const update = vi.fn(() => saving.promise);
    const remove = vi.fn().mockResolvedValue(undefined);
    const changed = knowledgeNotebookPageWithEdits(KNOWLEDGE_LIST_PAGE, {
      body: 'New body for review.',
    });
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'first',
        pages: [KNOWLEDGE_LIST_PAGE],
      })
      .mockResolvedValue({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'second',
        pages: [changed],
      });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': list,
          'knowledge.notebook.update': update,
          'knowledge.notebook.delete': remove,
        },
      })
    );
    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    const content = screen.getByRole('textbox', { name: 'Content' });
    await user.clear(content);
    await user.paste(changed.body);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(update).toHaveBeenCalledOnce();
    const open = () =>
      user.click(screen.getByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` }));
    await open();
    const dialog = await screen.findByRole('dialog', { name: 'Remove knowledge' });
    const confirm = within(dialog).getByRole('button', { name: 'Remove' });
    expect(confirm).toBeEnabled();
    await act(async () => saving.resolve({ notebookRevision: 'second' }));
    await screen.findByText(changed.body, { selector: 'p' });
    expect(list).toHaveBeenCalledTimes(2);
    const changedDialog = screen.getByRole('dialog', { name: 'Remove knowledge' });
    const stale = within(changedDialog).queryByRole('button', { name: 'Remove' });
    if (stale) await user.click(stale);
    expect(remove).not.toHaveBeenCalled();
    expect(changedDialog).toHaveTextContent(/changed|newer version/i);
    await user.click(within(changedDialog).getByRole('button', { name: /cancel|close/i }));
    expect(screen.getByText(changed.body, { selector: 'p' })).toBeVisible();
    await open();
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole('button', {
        name: 'Remove',
      })
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE_A.id,
      requestId: expect.any(String),
      baseRevision: 'second',
      path: changed.path,
      expectedContentDigest: changed.contentDigest,
      confirmRemoval: true,
      summary: `Remove ${changed.path}`,
    });
  });

  it('confirms removal and keeps the row until the authoritative refetch removes it', async () => {
    const user = userEvent.setup();
    const authoritativeRead = deferred<{
      knowledgeBaseId: string;
      notebookRevision: string;
      pages: (typeof KNOWLEDGE_LIST_PAGE)[];
    }>();
    const listKnowledge = vi
      .fn()
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [KNOWLEDGE_LIST_PAGE],
      })
      .mockReturnValueOnce(authoritativeRead.promise);
    const deleteKnowledge = vi.fn().mockResolvedValue(undefined);
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.delete': deleteKnowledge,
          'knowledge.notebook.list': listKnowledge,
        },
      })
    );

    await user.click(
      await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
    );
    const dialog = await screen.findByRole('dialog', { name: 'Remove knowledge' });
    expect(deleteKnowledge).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(deleteKnowledge).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        requestId: expect.any(String),
        baseRevision: 'notebook-fixture-revision',
        path: KNOWLEDGE_LIST_PAGE.path,
        expectedContentDigest: KNOWLEDGE_ENTRY.contentDigest,
        confirmRemoval: true,
        summary: `Remove ${KNOWLEDGE_LIST_PAGE.path}`,
      })
    );
    await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(2));
    expect(screen.getByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    authoritativeRead.resolve({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages: [],
    });
    await waitFor(() => expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument());
  });

  it.each(['offline', 'denied'])(
    'keeps a deleted row until a failed authoritative refetch is retried successfully (%s)',
    async (failure) => {
      const other = knowledgeNotebookPageFixture({
        id: 'other',
        title: 'Another page',
        body: 'Also visible.',
        workspaceId: WORKSPACE_A.id,
        timestamp: TIMESTAMP_OLD,
        contentDigest: 'sha256:' + 'c'.repeat(64),
      });
      const user = userEvent.setup();
      const listKnowledge = vi
        .fn()
        .mockResolvedValueOnce({
          knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
          notebookRevision: 'notebook-fixture-revision',
          pages: [KNOWLEDGE_LIST_PAGE, other],
        })
        .mockRejectedValueOnce(
          failure === 'denied'
            ? await coreFailure(403, 'workspace_access_denied', 'Access denied.')
            : new Error('authoritative read failed')
        )
        .mockResolvedValueOnce({
          knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
          notebookRevision: 'after-removal',
          pages: [other],
        });
      const deleteKnowledge = vi.fn().mockResolvedValue(undefined);
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            'knowledge.notebook.delete': deleteKnowledge,
            'knowledge.notebook.list': listKnowledge,
          },
        })
      );

      await user.click(
        await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
      );
      await user.click(
        within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole(
          'button',
          {
            name: 'Remove',
          }
        )
      );
      await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(2));

      const alert = await screen.findByRole('alert');
      if (failure === 'denied') {
        expect(alert).toHaveTextContent(failedResultRead + ' Check your access.');
      } else expect(alert).toHaveTextContent("Couldn't load knowledge.");
      expect(screen.getByRole('button', { name: 'Remove Another page' })).toBeEnabled();
      expect(screen.getByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
      expect(screen.getByText(KNOWLEDGE_ENTRY.content)).toBeInTheDocument();
      expect(deleteKnowledge).toHaveBeenCalledTimes(1);

      await user.click(within(alert).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(listKnowledge).toHaveBeenCalledTimes(3));
      expect(deleteKnowledge).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument()
      );
    }
  );

  it.each(['update', 'delete'] as const)(
    'keeps authoritative entry bytes after an unanswered %s',
    async (operation) => {
      const user = userEvent.setup();
      const mutation = vi.fn().mockRejectedValue(new Error(`${operation} failed`));
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            'knowledge.notebook.list': vi.fn().mockResolvedValue({
              knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
              notebookRevision: 'notebook-fixture-revision',
              pages: [KNOWLEDGE_LIST_PAGE],
            }),
            [operation === 'update' ? 'knowledge.notebook.update' : 'knowledge.notebook.delete']:
              mutation,
          },
        })
      );

      if (operation === 'update') {
        await user.click(
          await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` })
        );
        const title = screen.getByRole('textbox', { name: 'Title' });
        await user.clear(title);
        await user.click(title);
        await user.paste('Unsaved local wording');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
      } else {
        await user.click(
          await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
        );
        await user.click(
          within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole(
            'button',
            { name: 'Remove' }
          )
        );
      }

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        operation === 'update'
          ? unknownOutcome.pageEdit(KNOWLEDGE_LIST_PAGE.path)
          : unknownOutcome.pageRemove(KNOWLEDGE_LIST_PAGE.path)
      );
      expect(screen.getByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
      expect(screen.getByText(KNOWLEDGE_ENTRY.content, { selector: 'p' })).toBeInTheDocument();
      expect(mutation).toHaveBeenCalledTimes(1);
      if (operation === 'update') {
        await repeatChange(user);
        await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
        expect(mutation.mock.calls[1]).toEqual(mutation.mock.calls[0]);
      } else {
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
        await leaveChange(user);
        await removeFirstPage(user);
        await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
        expectNewRemoval(mutation.mock.calls);
      }
    }
  );

  async function removeFirstPage(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
    );
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole('button', {
        name: 'Remove',
      })
    );
  }
  function expectNewRemoval(calls: unknown[][]) {
    const first = requestIdFromCall(calls[0]);
    const next = requestIdFromCall(calls[1]);
    expect(first).toEqual(expect.any(String));
    expect(next).toEqual(expect.any(String));
    expect(next).not.toBe(first);
    for (const call of calls)
      expect(call[0]).toMatchObject({
        workspaceId: WORKSPACE_A.id,
        path: KNOWLEDGE_LIST_PAGE.path,
      });
  }

  // A-web-late-answer-P2
  it('explains inside the reopened removal dialog why a page saved as removed can not be confirmed yet', async () => {
    const user = userEvent.setup();
    const late = deferred<unknown>();
    const remove = vi.fn().mockReturnValueOnce(late.promise);
    const notebook = (pages: (typeof KNOWLEDGE_LIST_PAGE)[]) => ({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages,
    });
    const list = vi.fn().mockResolvedValue(notebook([KNOWLEDGE_LIST_PAGE]));
    renderApp(
      '/knowledge',
      makeClient({ core: { 'knowledge.notebook.list': list, 'knowledge.notebook.delete': remove } })
    );
    await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` });
    const passDeadline = holdDeadline();
    await removeFirstPage(user);
    await passDeadline();
    await leaveChange(user);
    await user.click(
      await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
    );
    const dialog = within(await screen.findByRole('dialog', { name: 'Remove knowledge' }));
    expect(dialog.getByRole('button', { name: 'Remove' })).toBeEnabled();

    const read = deferred<unknown>();
    list.mockReturnValue(read.promise);
    await act(async () => late.resolve(undefined));
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Remove' })).toBeDisabled());
    expect(await dialog.findAllByText(/^Saved\./)).toHaveLength(1);
    expect(screen.getAllByText(/^Saved\./)).toHaveLength(1);
    await act(async () => read.reject(new Error('Offline')));
    list.mockResolvedValue(notebook([]));
    await user.click(await dialog.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).toHaveBeenCalledOnce();
  });

  it('checks an unanswered removal without repeating it and asks for a new removal after Leave it', async () => {
    const user = userEvent.setup();
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('delete failed.'))
      .mockResolvedValue({});
    const list = vi.fn(async () => ({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages: remove.mock.calls.length < 2 ? [KNOWLEDGE_LIST_PAGE] : [],
    }));
    renderApp(
      '/knowledge',
      makeClient({ core: { 'knowledge.notebook.list': list, 'knowledge.notebook.delete': remove } })
    );
    await removeFirstPage(user);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.pageRemove(KNOWLEDGE_LIST_PAGE.path));
    expect(alert).not.toHaveTextContent('delete failed.');
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const before = list.mock.calls.length;
    await lookAgain(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    expect(remove).toHaveBeenCalledTimes(1);
    await leaveChange(user);
    await removeFirstPage(user);
    await waitFor(() => expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).toBeNull());
    expect(remove).toHaveBeenCalledTimes(2);
    expectNewRemoval(remove.mock.calls);
  });

  it.each(['create', 'update'] as const)(
    'replays the exact Workspace-bound %s command and requestId after an unknown failure',
    async (operation) => {
      const user = userEvent.setup();
      const privateText = `${operation} failed.`;
      const laterEntry = knowledgeNotebookPageFixture({
        id: 'mem3',
        title: 'Later preference',
        body: 'A fresh semantic edit.',
        workspaceId: WORKSPACE_A.id,
        timestamp: TIMESTAMP_OLD,
      });
      const mutation = vi
        .fn()
        .mockRejectedValueOnce(operationFailed(privateText))
        .mockResolvedValueOnce({ notebookRevision: 'published' })
        .mockResolvedValue({ notebookRevision: 'later' });
      const listKnowledge = vi.fn(async () => ({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision:
          mutation.mock.calls.length >= 2 ? 'published' : 'notebook-fixture-revision',
        pages:
          operation === 'create' && mutation.mock.calls.length < 2 ? [] : [KNOWLEDGE_LIST_PAGE],
      }));
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            'knowledge.notebook.list': listKnowledge,
            [`knowledge.notebook.${operation}`]: mutation,
          },
        })
      );

      if (operation === 'create') {
        await screen.findByText(/No notebook pages yet/i);
        await user.click(screen.getByRole('button', { name: 'Add knowledge' }));
        await user.click(screen.getByRole('textbox', { name: 'Title' }));
        await user.paste('Prefer concise memos');
        await user.click(screen.getByRole('textbox', { name: 'Content' }));
        await user.paste('Keep it short.');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else {
        await user.click(
          await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` })
        );
        const title = screen.getByRole('textbox', { name: 'Title' });
        await user.clear(title);
        await user.click(title);
        await user.paste('Unsaved local wording');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
      }

      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
      const firstCall = mutation.mock.calls[0];
      const firstRequestId = requestIdFromCall(firstCall);
      expect(firstCall?.[0]?.workspaceId).toBe(WORKSPACE_A.id);
      expect(typeof firstRequestId).toBe('string');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        operation === 'create'
          ? unknownOutcome.pageCreate
          : unknownOutcome.pageEdit(KNOWLEDGE_LIST_PAGE.path)
      );
      expect(alert).not.toHaveTextContent(privateText);
      await repeatChange(user);
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      expect(mutation.mock.calls[1]).toEqual(firstCall);
      expect(requestIdFromCall(mutation.mock.calls[1])).toBe(firstRequestId);

      if (operation === 'create') {
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
        );
        await user.click(screen.getByRole('button', { name: 'Add knowledge' }));
        await user.click(screen.getByRole('textbox', { name: 'Title' }));
        await user.paste(laterEntry.title);
        await user.click(screen.getByRole('textbox', { name: 'Content' }));
        await user.paste(laterEntry.content);
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else {
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument()
        );
        await user.click(screen.getByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
        const title = screen.getByRole('textbox', { name: 'Title' });
        await user.clear(title);
        await user.click(title);
        await user.paste(laterEntry.title);
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
      }

      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(3));
      expect(mutation.mock.calls[2]?.[0]?.workspaceId).toBe(WORKSPACE_A.id);
      const laterRequestId = requestIdFromCall(mutation.mock.calls[2]);
      expect(typeof laterRequestId).toBe('string');
      expect(laterRequestId).not.toBe(firstRequestId);
    }
  );

  it('holds the save of a page while its removal has no answer', async () => {
    const user = userEvent.setup();
    const deleteKnowledge = vi.fn().mockRejectedValue(new Error('delete failed'));
    const pendingUpdate = deferred<unknown>();
    const updateKnowledge = vi.fn().mockReturnValue(pendingUpdate.promise);
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.delete': deleteKnowledge,
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
          'knowledge.notebook.update': updateKnowledge,
        },
      })
    );

    await user.click(await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
    await user.type(screen.getByRole('textbox', { name: 'Content' }), ' more');
    await removeFirstPage(user);
    await screen.findByText(unknownOutcome.pageRemove(KNOWLEDGE_LIST_PAGE.path));
    expect(deleteKnowledge).toHaveBeenCalledTimes(1);

    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    expect(updateKnowledge).not.toHaveBeenCalled();
    await leaveChange(user);
    await user.click(save);
    await waitFor(() => expect(updateKnowledge).toHaveBeenCalledTimes(1));
    expect(deleteKnowledge).toHaveBeenCalledTimes(1);
  });

  it.each(['checking', 'failed'] as const)(
    'disables every exposed Knowledge write while the connection is %s',
    async (connection) => {
      const meta =
        connection === 'checking'
          ? vi.fn().mockReturnValue(new Promise(() => {}))
          : vi.fn().mockRejectedValue(new Error('offline'));
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            meta,
            'knowledge.notebook.list': vi.fn().mockResolvedValue({
              knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
              notebookRevision: 'notebook-fixture-revision',
              pages: [KNOWLEDGE_LIST_PAGE],
            }),
          },
        })
      );

      await screen.findByText(KNOWLEDGE_ENTRY.title);
      const writes = screen
        .getAllByRole('button')
        .filter((button) => /^(Add knowledge|Edit |Remove )/.test(button.textContent ?? ''));
      expect(writes).toHaveLength(3);
      for (const write of writes) expect(write).toBeDisabled();
    }
  );

  it.each(['create', 'update', 'delete'] as const)(
    'holds only conflicting Knowledge writes while a %s mutation is pending',
    async (operation) => {
      const user = userEvent.setup();
      const pending = deferred<unknown>();
      const other = knowledgeNotebookPageFixture({
        id: 'mem2',
        title: 'Second preference',
        body: 'A later memo.',
        workspaceId: WORKSPACE_A.id,
        timestamp: TIMESTAMP_OLD,
      });
      const write = vi.fn().mockReturnValue(pending.promise);
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            'knowledge.notebook.list': vi.fn().mockResolvedValue({
              knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
              notebookRevision: 'notebook-fixture-revision',
              pages: [KNOWLEDGE_LIST_PAGE, other],
            }),
            [`knowledge.notebook.${operation}`]: write,
          },
        })
      );

      await screen.findByText(KNOWLEDGE_ENTRY.title);
      if (operation === 'create') {
        await user.click(screen.getByRole('button', { name: 'Add knowledge' }));
        await user.click(screen.getByRole('textbox', { name: 'Title' }));
        await user.paste('New preference');
        await user.click(screen.getByRole('textbox', { name: 'Content' }));
        await user.paste('New content');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else if (operation === 'update') {
        await user.click(screen.getByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` }));
        const title = screen.getByRole('textbox', { name: 'Title' });
        await user.clear(title);
        await user.click(title);
        await user.paste('Changed preference');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
      } else {
        await user.click(screen.getByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` }));
        await user.click(
          within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole(
            'button',
            { name: 'Remove' }
          )
        );
      }

      const button = (name: string) => screen.getByRole('button', { name });
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      expect(button(`Edit ${other.title}`)).toBeEnabled();
      expect(button(`Remove ${other.title}`)).toBeEnabled();
      const remove = button(`Remove ${KNOWLEDGE_ENTRY.title}`);
      if (operation === 'delete') {
        expect(remove).toBeDisabled();
        expect(button('Add knowledge')).toBeEnabled();
        await user.click(button(`Edit ${KNOWLEDGE_ENTRY.title}`));
      } else {
        expect(remove).toBeEnabled();
        if (operation === 'create') expect(button(`Edit ${KNOWLEDGE_ENTRY.title}`)).toBeEnabled();
      }
      expect(button(operation === 'create' ? 'Save' : 'Save changes')).toBeDisabled();
      expect(write).toHaveBeenCalledTimes(1);
    }
  );

  it('reads and renders the bounded live Source projection', async () => {
    const listKnowledgeSources = vi.fn().mockResolvedValue({ items: [KNOWLEDGE_SOURCE] });
    renderApp(
      '/knowledge',
      makeClient({
        app: {
          'knowledge.source.list': listKnowledgeSources,
        },
      })
    );

    await screen.findByRole('button', { name: 'Maintain' });
    openKnowledgeMaintain();
    expect(await screen.findByText(KNOWLEDGE_SOURCE.title)).toBeInTheDocument();
    expect(screen.getByText('Transcript', { selector: ':not(option)' })).toBeInTheDocument();
    const statusBackgroundClasses = [
      'bg-info-bg',
      'bg-notice-bg',
      'bg-positive-bg',
      'bg-negative-bg',
      'bg-neutral-bg',
    ];
    const metadata = screen.getByText('Transcript', { selector: ':not(option)' });
    for (const statusClass of statusBackgroundClasses) {
      expect(metadata).not.toHaveClass(statusClass);
    }
    expect(document.body).not.toHaveTextContent('transcript');
    expect(listKnowledgeSources).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
    });
  });

  it('keeps a Loading skeleton visible until the attention read settles', async () => {
    const attentionRead = deferred<{ items: [] }>();
    renderApp(
      '/knowledge',
      makeClient({
        operations: { 'attention.list': vi.fn().mockReturnValue(attentionRead.promise) },

        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
        },
      })
    );

    expect(await screen.findByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();

    attentionRead.resolve({ items: [] });
    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument()
    );
  });

  it('leaves a failed bounded Store read retryable', async () => {
    const user = userEvent.setup();
    const listKnowledgeSources = vi
      .fn()
      .mockRejectedValueOnce(new Error('source read failed'))
      .mockResolvedValue({ items: [] });
    renderApp('/knowledge', makeClient({ app: { 'knowledge.source.list': listKnowledgeSources } }));

    await screen.findByRole('button', { name: 'Maintain' });
    openKnowledgeMaintain();
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listKnowledgeSources).toHaveBeenCalledTimes(2));
  });

  it('retries only the failed initial attention read', async () => {
    const user = userEvent.setup();
    // The screen may read the list more than once before the person asks again.
    let isRefused = true;
    const listHumanAttention = vi.fn(async () => {
      if (isRefused) throw new Error('attention read failed');
      return { items: [] };
    });
    const listKnowledgeSources = vi.fn().mockResolvedValue({ items: [] });
    const submitKnowledgeProposalDecision = vi.fn();
    renderApp(
      '/knowledge',
      makeClient({
        operations: { 'attention.list': listHumanAttention },
        app: {
          'knowledge.source.list': listKnowledgeSources,
          'knowledge.proposal.decide': submitKnowledgeProposalDecision,
        },
      })
    );

    const alert = await screen.findByRole('alert');
    const attemptsBeforeRetry = listHumanAttention.mock.calls.length;
    isRefused = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(alert).not.toBeInTheDocument());
    expect(listHumanAttention.mock.calls.length).toBeGreaterThan(attemptsBeforeRetry);
    expect(listKnowledgeSources).toHaveBeenCalledTimes(1);
    expect(submitKnowledgeProposalDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['Accept', 'accept_knowledge', 'accepted'],
    ['Reject', 'reject_knowledge', 'rejected'],
    ['Defer', 'defer', 'deferred'],
  ] as const)(
    'maps only the exact %s action from the Knowledge attention row',
    async (label, actionKind, decision) => {
      const user = userEvent.setup();
      const submitKnowledgeProposalDecision = vi.fn().mockResolvedValue({});
      const row = {
        ...KNOWLEDGE_PROPOSAL_ROW,
        actions: [{ kind: actionKind, label, method: 'POST' }],
      };
      renderApp(
        '/knowledge',
        makeClient({
          operations: {
            'attention.list': vi
              .fn()
              .mockResolvedValue({ items: [NON_KNOWLEDGE_PROPOSAL_DECOY, row] }),
          },
          app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },
        })
      );

      const action = await screen.findByRole('button', { name: label });
      for (const absentLabel of ['Accept', 'Reject', 'Defer'].filter((item) => item !== label)) {
        expect(screen.queryByRole('button', { name: absentLabel })).not.toBeInTheDocument();
      }
      if (decision === 'accepted') await inspectKnowledgeProposal(user);
      await user.click(action);
      await waitFor(() =>
        expect(submitKnowledgeProposalDecision).toHaveBeenCalledWith({
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          proposalId: 'kp_exact',
          candidateRevision: KNOWLEDGE_PROPOSAL_ROW.source.candidateRevision,
          ...{
            decision,
            requestId: expect.any(String),
          },
        })
      );
      expect(screen.queryByText(NON_KNOWLEDGE_PROPOSAL_DECOY.title)).not.toBeInTheDocument();
    }
  );

  it('omits unsupported proposal actions and exposes the disabled action reason', async () => {
    const user = userEvent.setup();
    const submitKnowledgeProposalDecision = vi.fn();
    const reason = 'The proposal is not ready for acceptance.';
    const row = {
      ...KNOWLEDGE_PROPOSAL_ROW,
      actions: [
        {
          kind: 'accept_knowledge',
          label: 'Accept',
          method: 'POST',
          disabled: true,
          reason,
        },
        { kind: 'open_thread', label: 'Unsupported proposal action', method: 'GET' },
      ],
    };
    renderApp(
      '/knowledge',
      makeClient({
        operations: { 'attention.list': vi.fn().mockResolvedValue({ items: [row] }) },
        app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },
      })
    );

    const accept = await screen.findByRole('button', { name: 'Accept' });
    expect(accept).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Unsupported proposal action' })
    ).not.toBeInTheDocument();
    await user.click(accept);
    expect(submitKnowledgeProposalDecision).not.toHaveBeenCalled();
  });

  it('keeps proposal visibility authoritative until attention refetch settles', async () => {
    const user = userEvent.setup();
    const authoritativeRead = deferred<{ items: (typeof KNOWLEDGE_PROPOSAL_ROW)[] }>();
    const successfulRead = deferred<{ items: (typeof KNOWLEDGE_PROPOSAL_ROW)[] }>();
    const listHumanAttention = vi
      .fn()
      .mockResolvedValueOnce({ items: [KNOWLEDGE_PROPOSAL_ROW] })
      .mockReturnValueOnce(authoritativeRead.promise)
      .mockReturnValueOnce(successfulRead.promise);
    const decisionPost = deferred<unknown>();
    const submitKnowledgeProposalDecision = vi.fn().mockReturnValue(decisionPost.promise);
    renderApp(
      '/knowledge',
      makeClient({
        operations: { 'attention.list': listHumanAttention },
        app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },
      })
    );

    await inspectKnowledgeProposal(user);
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1));
    for (const label of ['Accept', 'Reject', 'Defer']) {
      expect(screen.getByRole('button', { name: label })).toBeDisabled();
    }
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);

    decisionPost.resolve({ review: { decision: 'accepted' } });
    await waitFor(() => expect(listHumanAttention).toHaveBeenCalledTimes(2));
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW.title)).toBeInTheDocument();
    for (const label of ['Accept', 'Reject', 'Defer']) {
      expect(screen.getByRole('button', { name: label })).toBeDisabled();
    }

    authoritativeRead.reject(new Error('authoritative attention refetch failed'));
    const alert = await screen.findByRole('alert');
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW.title)).toBeInTheDocument();
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listHumanAttention).toHaveBeenCalledTimes(3));
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW.title)).toBeInTheDocument();

    successfulRead.resolve({ items: [] });
    await waitFor(() =>
      expect(screen.queryByText(KNOWLEDGE_PROPOSAL_ROW.title)).not.toBeInTheDocument()
    );
  });

  it('preserves a failed proposal row for explicit fresh-request retry without replay', async () => {
    const user = userEvent.setup();
    const submitKnowledgeProposalDecision = vi
      .fn()
      .mockRejectedValue(await coreFailure(403, 'forbidden', 'Access denied.'));
    renderApp(
      '/knowledge',
      makeClient({
        operations: {
          'attention.list': vi.fn().mockResolvedValue({ items: [KNOWLEDGE_PROPOSAL_ROW] }),
        },
        app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    await screen.findByRole('alert');
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW.title)).toBeInTheDocument();
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    const firstRequestId = submitKnowledgeProposalDecision.mock.calls[0]?.[0].requestId;

    expect(firstRequestId).toEqual(expect.any(String));
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(2));
    expect(submitKnowledgeProposalDecision.mock.calls[1]).toEqual([
      { ...submitKnowledgeProposalDecision.mock.calls[0][0], requestId: expect.any(String) },
    ]);
    expect(submitKnowledgeProposalDecision.mock.calls[1][0].requestId).not.toBe(firstRequestId);
  });

  it('does not render or retry a Workspace A proposal decision failure in Workspace B', async () => {
    const user = userEvent.setup();
    const proposalB = {
      ...KNOWLEDGE_PROPOSAL_ROW,
      id: 'proposal-b',
      title: 'Review knowledge proposal for workspace B',
      source: {
        ...KNOWLEDGE_PROPOSAL_ROW.source,
        ownerScope: { kind: 'workspace' as const, workspaceId: WORKSPACE_B.id },
        knowledgeProposalId: 'kp_b',
        workspaceId: WORKSPACE_B.id,
      },
    };
    const submitKnowledgeProposalDecision = vi
      .fn()
      .mockRejectedValue(new TypeError('decision failed.'));
    const listHumanAttention = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({
          items: workspaceId === WORKSPACE_B.id ? [proposalB] : [KNOWLEDGE_PROPOSAL_ROW],
        })
      );
    renderApp(
      '/knowledge',
      makeClient({
        core: {},
        app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },

        operations: {
          'attention.list': listHumanAttention,

          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("We don't know if your proposal decision was recorded.");
    expect(alert).not.toHaveTextContent('decision failed.');
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    expect(submitKnowledgeProposalDecision.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_A.id);
    expect(submitKnowledgeProposalDecision.mock.calls[0]?.[0]?.proposalId).toBe('kp_exact');
    expect(submitKnowledgeProposalDecision.mock.calls[0][0].decision).toBe('rejected');
    const firstRequestId = requestIdFromCall(submitKnowledgeProposalDecision.mock.calls[0]);
    expect(typeof firstRequestId).toBe('string');

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    expect(await screen.findByText(proposalB.title)).toBeInTheDocument();
    expect(screen.queryByText(KNOWLEDGE_PROPOSAL_ROW.title)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    expect(callsOn(submitKnowledgeProposalDecision, WORKSPACE_B.id)).toHaveLength(0);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
    expect(await screen.findByText(KNOWLEDGE_PROPOSAL_ROW.title)).toBeInTheDocument();
    const returned = await screen.findByRole('alert');
    expect(returned).toHaveTextContent("We don't know if your proposal decision was recorded.");
    expect(returned).not.toHaveTextContent('decision failed.');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1);
    expect(callsOn(submitKnowledgeProposalDecision, WORKSPACE_A.id)).toHaveLength(1);
    expect(callsOn(submitKnowledgeProposalDecision, WORKSPACE_B.id)).toHaveLength(0);
  });

  it.each(['checking', 'failed'] as const)(
    'disables proposal decisions while the connection is %s',
    async (connection) => {
      const meta =
        connection === 'checking'
          ? vi.fn().mockReturnValue(new Promise(() => {}))
          : vi.fn().mockRejectedValue(new Error('offline'));
      renderApp(
        '/knowledge',
        makeClient({
          operations: {
            'attention.list': vi.fn().mockResolvedValue({ items: [KNOWLEDGE_PROPOSAL_ROW] }),
          },

          core: { meta },
        })
      );

      await screen.findByText(KNOWLEDGE_PROPOSAL_ROW.title);
      await waitFor(() => {
        for (const label of ['Accept', 'Reject', 'Defer']) {
          expect(screen.getByRole('button', { name: label })).toBeDisabled();
        }
      });
    }
  );

  it('registers a source from the Sources panel, refetches the list, and reads the selected source', async () => {
    const user = userEvent.setup();
    const authoritativeSources = deferred<{ items: (typeof KNOWLEDGE_SOURCE)[] }>();
    const listKnowledgeSources = vi
      .fn()
      .mockResolvedValueOnce({ items: [KNOWLEDGE_SOURCE] })
      .mockReturnValueOnce(authoritativeSources.promise);
    const registerKnowledgeSource = vi.fn().mockResolvedValue({
      source: { ...REGISTERED_SOURCE, title: 'Mutation source must not become visible' },
      derivedRepresentations: [SOURCE_DERIVED_REPRESENTATION],
    });
    const readKnowledgeSource = vi.fn().mockResolvedValue({
      source: KNOWLEDGE_SOURCE,
      derivedRepresentations: [SOURCE_DERIVED_REPRESENTATION],
    });
    renderApp(
      '/knowledge',
      makeClient({
        app: {
          'knowledge.source.list': listKnowledgeSources,
          'knowledge.source.read': readKnowledgeSource,
          'knowledge.source.register': registerKnowledgeSource,
        },
      })
    );

    await screen.findByRole('button', { name: 'Maintain' });
    openKnowledgeMaintain();
    expect(await screen.findByText(KNOWLEDGE_SOURCE.title)).toBeInTheDocument();
    const sources = knowledgePanel('Sources');
    await selectListedOption(user, sources, 'Source kind', SOURCE_KIND_OPTION);
    await fillKnowledgeFields(user, sources, [
      ['Source title', REGISTER_SOURCE_INPUT.title],
      ['Source content', REGISTER_SOURCE_INPUT.content],
    ]);
    await user.click(within(sources).getByRole('button', { name: 'Register source' }));
    await waitFor(() =>
      expect(registerKnowledgeSource).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{
          requestId: expect.any(String),
          kind: REGISTER_SOURCE_INPUT.kind,
          title: REGISTER_SOURCE_INPUT.title,
          content: REGISTER_SOURCE_INPUT.content,
        },
      })
    );
    await waitFor(() => expect(listKnowledgeSources).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Mutation source must not become visible')).not.toBeInTheDocument();
    expect(registerKnowledgeSource).toHaveBeenCalledTimes(1);

    authoritativeSources.resolve({ items: [KNOWLEDGE_SOURCE, REGISTERED_SOURCE] });
    expect(await within(sources).findByText(REGISTERED_SOURCE.title)).toBeInTheDocument();
    await user.click(
      within(sources).getByRole('button', { name: `View ${KNOWLEDGE_SOURCE.title}` })
    );
    await waitFor(() =>
      expect(readKnowledgeSource).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        sourceId: KNOWLEDGE_SOURCE.id,
      })
    );
    expect(within(sources).getByText('Text')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(SOURCE_DERIVED_REPRESENTATION.path);
    expect(readKnowledgeSource).toHaveBeenCalledTimes(1);
  });

  it('reads indexes then retrieves and prepares context from the Retrieval panel', async () => {
    const user = userEvent.setup();
    const cjkEntry = knowledgeNotebookPageFixture({
      id: KNOWLEDGE_LIST_PAGE.id,
      title: '发布节奏',
      body: '发布评审每周进行。',
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
      path: KNOWLEDGE_LIST_PAGE.path,
      contentDigest: KNOWLEDGE_LIST_PAGE.contentDigest,
    });
    const cjkQuery = '发布 评审';
    const readKnowledgeIndexes = vi.fn().mockResolvedValue(KNOWLEDGE_INDEXES);
    const retrieveKnowledge = vi.fn().mockResolvedValue(KNOWLEDGE_RETRIEVAL);
    const prepareKnowledgeContext = vi.fn().mockResolvedValue(KNOWLEDGE_CONTEXT);
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [cjkEntry],
          }),
        },
        app: {
          'knowledge.context.prepare': prepareKnowledgeContext,
          'knowledge.indexes': readKnowledgeIndexes,
          'knowledge.retrieval': retrieveKnowledge,
        },
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    const retrieval = knowledgePanel('Retrieval');
    await waitFor(() =>
      expect(readKnowledgeIndexes).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
      })
    );
    expect(document.body).not.toHaveTextContent('knowledge/pages/mem1.md');

    await fillKnowledgeFields(user, retrieval, [['Query', cjkQuery]]);
    await user.click(within(retrieval).getByRole('button', { name: 'Retrieve' }));
    await waitFor(() =>
      expect(retrieveKnowledge).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{ query: cjkQuery },
      })
    );
    expect(await within(retrieval).findByText(KNOWLEDGE_ENTRY.id)).toBeInTheDocument();
    expect(KNOWLEDGE_RETRIEVAL).not.toHaveProperty('traceId');
    expect(KNOWLEDGE_RETRIEVAL).not.toHaveProperty('retrievalTraceRef');
    expect(within(retrieval).getByText(cjkEntry.title)).toBeInTheDocument();
    expect(within(retrieval).getByText(cjkEntry.body)).toBeInTheDocument();
    expect(within(retrieval).getByText('Sensitive content')).toBeInTheDocument();
    expect(screen.queryByText('sensitive_content')).not.toBeInTheDocument();

    await user.click(within(retrieval).getByRole('button', { name: 'Prepare context' }));
    await waitFor(() =>
      expect(prepareKnowledgeContext).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{ query: cjkQuery },
      })
    );
    expect(await within(retrieval).findByText('prepared')).toBeInTheDocument();
    expect(readKnowledgeIndexes).toHaveBeenCalledTimes(1);
    expect(retrieveKnowledge).toHaveBeenCalledTimes(1);
    expect(prepareKnowledgeContext).toHaveBeenCalledTimes(1);
  });

  it('shows selected retrieval titles, bounded current previews, and content links without excluded content', async () => {
    const user = userEvent.setup();
    const firstBody = `${'Current knowledge. '.repeat(30)}Full ending.`;
    const first = knowledgeNotebookPageFixture({
      id: KNOWLEDGE_LIST_PAGE.id,
      title: KNOWLEDGE_ENTRY.title,
      body: firstBody,
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
      path: KNOWLEDGE_LIST_PAGE.path,
      contentDigest: KNOWLEDGE_LIST_PAGE.contentDigest,
    });
    const second = knowledgeNotebookPageFixture({
      id: 'mem2',
      title: 'Second selected page',
      body: KNOWLEDGE_ENTRY_B.body,
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
    });
    const excluded = knowledgeNotebookPageFixture({
      id: 'old-plan',
      title: 'Excluded private plan',
      body: 'Excluded plan content must not become a retrieval preview.',
      workspaceId: WORKSPACE_A.id,
      timestamp: TIMESTAMP_OLD,
    });
    const result = {
      ...KNOWLEDGE_RETRIEVAL,
      selected: [
        KNOWLEDGE_RETRIEVAL.selected[0],
        {
          ...KNOWLEDGE_RETRIEVAL.selected[0],
          reference: {
            scopeId: workspaceKnowledgePageScope(WORKSPACE_A.id),
            objectId: second.id,
          },
        },
        {
          ...KNOWLEDGE_RETRIEVAL.selected[0],
          reference: {
            scopeId: workspaceKnowledgePageScope(WORKSPACE_A.id),
            objectId: 'missing-page',
          },
        },
      ],
    };
    const listKnowledge = vi.fn().mockResolvedValue({
      knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
      notebookRevision: 'notebook-fixture-revision',
      pages: [excluded, second, first],
    });
    const retrieveKnowledge = vi.fn().mockResolvedValue(result);
    renderApp(
      '/knowledge',
      makeClient({
        core: { 'knowledge.notebook.list': listKnowledge },
        app: { 'knowledge.retrieval': retrieveKnowledge },
      })
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    const retrieval = knowledgePanel('Retrieval');
    await fillKnowledgeFields(user, retrieval, [['Query', RETRIEVAL_QUERY]]);
    await user.click(within(retrieval).getByRole('button', { name: 'Retrieve' }));
    await within(retrieval).findByText(first.title);

    expect(within(retrieval).getByText(first.title)).toBeInTheDocument();
    expect(within(retrieval).getByText(`${first.body.slice(0, 240)}…`)).toBeInTheDocument();
    expect(within(retrieval).queryByText(first.body)).not.toBeInTheDocument();
    expect(within(retrieval).getByText(second.title)).toBeInTheDocument();
    expect(within(retrieval).getByText(second.body)).toBeInTheDocument();
    expect(
      within(retrieval).getByText('Current content; may differ from the search result.')
    ).toBeInTheDocument();
    const hits = within(retrieval).getAllByRole('listitem');
    expect(hits).toHaveLength(3);
    for (const [index, selected] of result.selected.entries()) {
      expect(within(hits[index]).getByText(selected.reference.objectId)).toBeInTheDocument();
    }
    expect(within(hits[2]).getByText('Current content unavailable.')).toBeInTheDocument();
    expect(within(hits[2]).queryByRole('link')).not.toBeInTheDocument();
    for (const entry of [first, second]) {
      const link = within(retrieval).getByRole('link', {
        name: `View current content: ${entry.title}`,
      });
      const target = document.getElementById(
        decodeURIComponent(link.getAttribute('href')?.slice(1) ?? '')
      );
      expect(target).not.toBeNull();
      expect(target).toHaveTextContent(entry.title);
      expect(target).toHaveTextContent(entry.body);
      expect(target).toHaveAttribute('tabindex', '-1');
      expect(retrieval).not.toContainElement(target);
    }
    expect(within(retrieval).queryByText(excluded.title)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(excluded.content)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(excluded.id)).not.toBeInTheDocument();
    expect(within(retrieval).getByText('Sensitive content')).toBeInTheDocument();
    expect(listKnowledge.mock.calls).toEqual([[{ workspaceId: WORKSPACE_A.id, limit: 50 }]]);
    expect(retrieveKnowledge.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE_A.id, ...{ query: RETRIEVAL_QUERY } }],
    ]);
  });

  it("does not resolve another owner's matching page path as current Workspace content", async () => {
    const user = userEvent.setup();
    const otherWorkspaceResult = {
      ...KNOWLEDGE_RETRIEVAL,
      sourceScope: workspaceKnowledgePageScope(WORKSPACE_B.id),
      selected: [
        {
          ...KNOWLEDGE_RETRIEVAL.selected[0],
          reference: {
            scopeId: workspaceKnowledgePageScope(WORKSPACE_B.id),
            objectId: KNOWLEDGE_ENTRY.id,
          },
        },
      ],
      excluded: [],
    };
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
        },
        app: { 'knowledge.retrieval': vi.fn().mockResolvedValue(otherWorkspaceResult) },
      })
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    const retrieval = knowledgePanel('Retrieval');
    await fillKnowledgeFields(user, retrieval, [['Query', RETRIEVAL_QUERY]]);
    await user.click(within(retrieval).getByRole('button', { name: 'Retrieve' }));

    expect(await within(retrieval).findByText(KNOWLEDGE_ENTRY.id)).toBeInTheDocument();
    expect(within(retrieval).getByText('Current content unavailable.')).toBeInTheDocument();
    expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.content)).not.toBeInTheDocument();
    expect(within(retrieval).queryByRole('link')).not.toBeInTheDocument();
  });

  it('keeps the search selection while current content changes or becomes unavailable', async () => {
    const user = userEvent.setup();
    const listKnowledge = vi
      .fn()
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [KNOWLEDGE_LIST_PAGE],
      })
      .mockResolvedValueOnce({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [UPDATED_KNOWLEDGE_LIST_PAGE],
      })
      .mockResolvedValue({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        items: [],
      });
    const retrieveKnowledge = vi.fn().mockResolvedValue(KNOWLEDGE_RETRIEVAL);
    const queryClient = renderApp(
      '/knowledge',
      makeClient({
        core: { 'knowledge.notebook.list': listKnowledge },
        app: { 'knowledge.retrieval': retrieveKnowledge },
      })
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    const retrieval = knowledgePanel('Retrieval');
    await fillKnowledgeFields(user, retrieval, [['Query', RETRIEVAL_QUERY]]);
    await user.click(within(retrieval).getByRole('button', { name: 'Retrieve' }));
    expect(await within(retrieval).findByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceKeys.knowledge(WORKSPACE_A.id) });
    });
    expect(await within(retrieval).findByText(UPDATED_KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
    expect(within(retrieval).getByText(UPDATED_KNOWLEDGE_ENTRY.content)).toBeInTheDocument();
    expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceKeys.knowledge(WORKSPACE_A.id) });
    });
    expect(await within(retrieval).findByText('Current content unavailable.')).toBeInTheDocument();
    expect(within(retrieval).queryByRole('link')).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(UPDATED_KNOWLEDGE_ENTRY.content)).not.toBeInTheDocument();
    expect(within(retrieval).getByText(KNOWLEDGE_ENTRY.id)).toBeInTheDocument();
    expect(retrieveKnowledge).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'access denial', error: accessDenied('Private permission details') },
    { name: 'read failure', error: operationFailed('Private storage details') },
  ])(
    'does not compose cached retrieval content after current Knowledge $name',
    async ({ error }) => {
      const user = userEvent.setup();
      const listKnowledge = vi
        .fn()
        .mockResolvedValueOnce({
          knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
          notebookRevision: 'notebook-fixture-revision',
          pages: [KNOWLEDGE_LIST_PAGE],
        })
        .mockRejectedValue(error);
      const queryClient = renderApp(
        '/knowledge',
        makeClient({
          core: { 'knowledge.notebook.list': listKnowledge },
          app: { 'knowledge.retrieval': vi.fn().mockResolvedValue(KNOWLEDGE_RETRIEVAL) },
        })
      );
      await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
      const retrieval = knowledgePanel('Retrieval');
      await fillKnowledgeFields(user, retrieval, [['Query', RETRIEVAL_QUERY]]);
      await user.click(within(retrieval).getByRole('button', { name: 'Retrieve' }));
      expect(await within(retrieval).findByText(KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: workspaceKeys.knowledge(WORKSPACE_A.id) });
      });

      // TanStack retains the previous data on a failed refetch; it is not current read authority.
      expect(queryClient.getQueryData(workspaceKeys.knowledge(WORKSPACE_A.id))).toEqual({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: [KNOWLEDGE_LIST_PAGE],
      });
      expect(
        await within(retrieval).findByText('Current content unavailable.')
      ).toBeInTheDocument();
      expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
      expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.content)).not.toBeInTheDocument();
      expect(within(retrieval).queryByRole('link')).not.toBeInTheDocument();
      expect(within(retrieval).getByText(KNOWLEDGE_ENTRY.id)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(error.message);
    }
  );

  it('does not compose a late Workspace A retrieval with Workspace B current content', async () => {
    const user = userEvent.setup();
    const pending = deferred<typeof KNOWLEDGE_RETRIEVAL>();
    const collidingB = { ...KNOWLEDGE_LIST_PAGE_B, id: KNOWLEDGE_LIST_PAGE.id };
    const retrieveKnowledge = vi.fn().mockReturnValue(pending.promise);
    const queryClient = renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi
            .fn()
            .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({
              knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
              notebookRevision: 'notebook-fixture-revision',
              pages: workspaceId === WORKSPACE_A.id ? [KNOWLEDGE_LIST_PAGE] : [collidingB],
            })),
        },
        app: { 'knowledge.retrieval': retrieveKnowledge },

        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    await fillKnowledgeFields(user, knowledgePanel('Retrieval'), [['Query', RETRIEVAL_QUERY]]);
    await user.click(within(knowledgePanel('Retrieval')).getByRole('button', { name: 'Retrieve' }));
    await waitFor(() => expect(retrieveKnowledge).toHaveBeenCalledTimes(1));
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await screen.findByText(collidingB.title);
    await act(async () => {
      pending.resolve(KNOWLEDGE_RETRIEVAL);
    });
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()[0].state.status).toBe('success')
    );

    const retrieval = knowledgePanel('Retrieval');
    expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.id)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(collidingB.title)).not.toBeInTheDocument();
    expect(within(retrieval).queryByText(collidingB.content)).not.toBeInTheDocument();
    expect(within(retrieval).queryByRole('link')).not.toBeInTheDocument();
    expect(retrieveKnowledge.mock.calls).toEqual([
      [{ workspaceId: WORKSPACE_A.id, ...{ query: RETRIEVAL_QUERY } }],
    ]);
  });

  it('shows answer uncertainty and citation scopes without linking Server pages to Workspace content', async () => {
    const user = userEvent.setup();
    const uncertainty = 'Server guidance does not cover the current Workspace deadline.';
    const serverCitation = {
      ...KNOWLEDGE_ANSWER.citations[0],
      reference: {
        scopeId: `page/server/${SERVER_KNOWLEDGE_BASE_ID}`,
        objectId: KNOWLEDGE_ENTRY.id,
      },
      revision: 'server-notebook-revision-fixture',
      contentDigest: KNOWLEDGE_ENTRY.contentDigest,
      title: 'Server update guidance',
      excerpt: 'Keep updates brief across all Workspaces.',
    };
    renderApp(
      '/knowledge',
      makeClient({
        app: {
          'knowledge.answer': vi.fn().mockResolvedValue({
            ...KNOWLEDGE_ANSWER,
            citations: [...KNOWLEDGE_ANSWER.citations, serverCitation],
            uncertainty,
          }),
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
        },
      })
    );

    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    const manager = knowledgePanel('Manager');
    await fillKnowledgeFields(user, manager, [['Question', MANAGER_QUESTION]]);
    await user.click(within(manager).getByRole('button', { name: 'Answer' }));
    const citations = await within(manager).findByRole('list', { name: 'Citations' });
    expect(within(manager).getByText(uncertainty)).toBeVisible();
    const [workspaceCitationRow, serverCitationRow] = within(citations).getAllByRole('listitem');
    expect(within(workspaceCitationRow).getByText('Workspace Knowledge')).toBeVisible();
    expect(within(serverCitationRow).getByText('Server Knowledge')).toBeVisible();
    expect(
      within(serverCitationRow).getByText('Notebook revision: server-notebook-revision-fixture')
    ).toBeVisible();
    expect(
      within(serverCitationRow).getByText(`Content digest: ${KNOWLEDGE_ENTRY.contentDigest}`)
    ).toBeVisible();
    expect(within(workspaceCitationRow).getByRole('link')).toHaveAttribute(
      'href',
      `#${encodeURIComponent(`knowledge-content-${encodeURIComponent(WORKSPACE_A.id)}-${encodeURIComponent(KNOWLEDGE_ENTRY.id)}`)}`
    );
    expect(within(citations).getAllByRole('link')).toHaveLength(1);
    expect(within(serverCitationRow).queryByRole('link')).not.toBeInTheDocument();
    expect(within(serverCitationRow).getByText('Current content unavailable.')).toBeVisible();
  });

  it('answers, suggests repairs, and inspects health from the Manager panel', async () => {
    const user = userEvent.setup();
    const answerKnowledgeManager = vi.fn().mockResolvedValue(KNOWLEDGE_ANSWER);
    const suggestKnowledgeRepairs = vi.fn().mockResolvedValue(KNOWLEDGE_REPAIRS);
    const checkKnowledgeHealth = vi.fn().mockResolvedValue(KNOWLEDGE_HEALTH);
    const draftKnowledgeProposal = vi.fn();
    const reverseKnowledgeProposal = vi.fn();
    renderApp(
      '/knowledge',
      makeClient({
        app: {
          'knowledge.answer': answerKnowledgeManager,
          'knowledge.health.check': checkKnowledgeHealth,
          'knowledge.proposal.draft': draftKnowledgeProposal,
          'knowledge.proposal.reverse': reverseKnowledgeProposal,
          'knowledge.repair.suggest': suggestKnowledgeRepairs,
        },
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    const manager = knowledgePanel('Manager');
    expect(
      within(manager).queryByRole('button', { name: 'Draft proposal' })
    ).not.toBeInTheDocument();
    expect(
      within(manager).queryByRole('button', { name: 'Reverse proposal' })
    ).not.toBeInTheDocument();

    await fillKnowledgeFields(user, manager, [['Question', MANAGER_QUESTION]]);
    await user.click(within(manager).getByRole('button', { name: 'Answer' }));
    await waitFor(() =>
      expect(answerKnowledgeManager).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{ query: MANAGER_QUESTION },
      })
    );
    expect(await within(manager).findByText(KNOWLEDGE_ANSWER.answer)).toBeInTheDocument();

    await user.click(within(manager).getByRole('button', { name: 'Suggest repairs' }));
    await user.click(within(manager).getByRole('button', { name: 'Check health' }));
    await waitFor(() =>
      expect(suggestKnowledgeRepairs).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{ limit: 10 },
      })
    );
    await waitFor(() =>
      expect(checkKnowledgeHealth).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        ...{ limit: 10 },
      })
    );
    expect(await within(manager).findByText(KNOWLEDGE_HEALTH.summary)).toBeInTheDocument();
    expect(within(manager).getByText(KNOWLEDGE_REPAIR.title)).toBeInTheDocument();
    expect(draftKnowledgeProposal).not.toHaveBeenCalled();
    expect(reverseKnowledgeProposal).not.toHaveBeenCalled();
    expect(answerKnowledgeManager).toHaveBeenCalledTimes(1);
    expect(suggestKnowledgeRepairs).toHaveBeenCalledTimes(1);
    expect(checkKnowledgeHealth).toHaveBeenCalledTimes(1);
  });

  async function openRegistration(register: ReturnType<typeof vi.fn>) {
    const { mounted } = mountApp(
      '/knowledge',
      makeClient({
        app: {
          'knowledge.source.register': register,
          'knowledge.source.list': vi.fn().mockResolvedValue({ items: [KNOWLEDGE_SOURCE] }),
        },
      })
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    return { panel: knowledgePanel('Sources'), mounted };
  }

  it('scopes an unanswered knowledge.source.register to the Sources panel without retrying', async () => {
    const user = userEvent.setup();
    const register = vi.fn().mockRejectedValue(new TypeError('Source register rejected.'));
    const { panel } = await openRegistration(register);
    await selectListedOption(user, panel, 'Source kind', SOURCE_KIND_OPTION);
    await fillKnowledgeFields(user, panel, [
      ['Source title', REGISTER_SOURCE_INPUT.title],
      ['Source content', REGISTER_SOURCE_INPUT.content],
    ]);
    await user.click(within(panel).getByRole('button', { name: 'Register source' }));
    const notice = "We don't know if the source was registered.";
    expect(await within(panel).findByText(notice)).toBeVisible();
    expect(screen.getAllByText(notice)).toHaveLength(1);
    expect(document.body).not.toHaveTextContent('Source register rejected.');
    expect(within(panel).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Register source' })).toBeDisabled();
    expect(register).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE_A.id,
      ...REGISTER_SOURCE_INPUT,
      requestId: expect.any(String),
    });
  });

  checkForms(
    [
      {
        id: 'register-source',
        operation: 'knowledge.source.register',
        async open(user) {
          const register = vi
            .fn()
            .mockResolvedValue({ source: REGISTERED_SOURCE, derivedRepresentations: [] });
          const visit = await openRegistration(register);
          const mounted = visit.mounted;
          let panel = visit.panel;
          let controls = within(panel);
          const field = (name: string) => controls.getByRole<HTMLInputElement>('textbox', { name });
          const button = () => controls.getByRole('button', { name: 'Register source' });
          return {
            visit: {
              mounted,
              fields: () => [
                field('Source title'),
                field('Source content'),
                controls.getByRole('button', { name: /Source kind$/i }),
              ],
              async reopen() {
                await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
                panel = knowledgePanel('Sources');
                controls = within(panel);
              },
            },
            calls: register.mock.calls,
            write: register,
            async fill(pass) {
              if (pass === 2) await waitFor(() => expect(button()).toBeEnabled());
              const next = pass === 1 ? REGISTER_SOURCE_INPUT : NEXT_REGISTER_SOURCE_INPUT;
              await selectListedOption(
                user,
                panel,
                'Source kind',
                pass === 1 ? SOURCE_KIND_OPTION : NEXT_SOURCE_KIND_OPTION
              );
              await fillKnowledgeFields(user, panel, [
                ['Source title', next.title],
                ['Source content', next.content],
              ]);
            },
            read() {
              const picker = controls.getByRole('button', { name: /Source kind$/i });
              const kind = picker.textContent?.trim().toLowerCase();
              expect([REGISTER_SOURCE_INPUT.kind, NEXT_REGISTER_SOURCE_INPUT.kind]).toContain(kind);
              return {
                workspaceId: WORKSPACE_A.id,
                kind,
                title: field('Source title').value,
                content: field('Source content').value,
              };
            },
            press: () => user.click(button()),
          };
        },
      },
    ],
    { revisit: true }
  );

  it.each([
    {
      method: 'knowledge.source.read',
      panel: 'Sources' as const,
      kind: 'failed',
      privateText: 'Source not found.',
      error: new ApiCallError(404, 'Source not found.', { code: 'not_found' }),
      message: /couldn't load/i,
      action: `View ${KNOWLEDGE_SOURCE.title}`,
      seed: { 'knowledge.source.list': { items: [KNOWLEDGE_SOURCE] } },
      success: {
        source: KNOWLEDGE_SOURCE,
        derivedRepresentations: [SOURCE_DERIVED_REPRESENTATION],
      },
      result: 'Text',
      expected: [
        [{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', sourceId: KNOWLEDGE_SOURCE.id }],
      ],
    },
    {
      method: 'knowledge.indexes',
      panel: 'Retrieval' as const,
      kind: 'denied',
      privateText: 'Index read denied.',
      error: accessDenied('Index read denied.'),
      message: /couldn't load|access denied/i,
      success: KNOWLEDGE_INDEXES,
      result: null,
      expected: [[{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' }]],
    },
    {
      method: 'knowledge.indexes',
      panel: 'Retrieval' as const,
      kind: 'failed',
      privateText: 'Index read failed.',
      error: operationFailed('Index read failed.'),
      message: /couldn't load/i,
      success: KNOWLEDGE_INDEXES,
      result: null,
      expected: [[{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' }]],
    },
    {
      method: 'knowledge.retrieval',
      panel: 'Retrieval' as const,
      kind: 'failed',
      privateText: 'Retrieval rejected.',
      error: operationFailed('Retrieval rejected.'),
      message: /couldn't retrieve/i,
      action: 'Retrieve',
      fields: [['Query', RETRIEVAL_QUERY]] as const,
      success: KNOWLEDGE_RETRIEVAL,
      result: KNOWLEDGE_ENTRY.id,
      expected: [
        [{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', ...{ query: RETRIEVAL_QUERY } }],
      ],
    },
    {
      method: 'knowledge.context.prepare',
      panel: 'Retrieval' as const,
      kind: 'failed',
      privateText: 'Context rejected.',
      error: operationFailed('Context rejected.'),
      message: /couldn't prepare/i,
      action: 'Prepare context',
      fields: [['Query', RETRIEVAL_QUERY]] as const,
      success: KNOWLEDGE_CONTEXT,
      result: 'prepared',
      expected: [
        [{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', ...{ query: RETRIEVAL_QUERY } }],
      ],
    },
    {
      method: 'knowledge.answer',
      panel: 'Manager' as const,
      kind: 'failed',
      privateText: 'Answer rejected.',
      error: operationFailed('Answer rejected.'),
      message: /couldn't answer/i,
      action: 'Answer',
      fields: [['Question', MANAGER_QUESTION]] as const,
      success: KNOWLEDGE_ANSWER,
      result: KNOWLEDGE_ANSWER.answer,
      expected: [
        [
          {
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
            ...{ query: MANAGER_QUESTION },
          },
        ],
      ],
    },
    {
      method: 'knowledge.repair.suggest',
      panel: 'Manager' as const,
      kind: 'denied',
      privateText: 'Repair suggestion denied.',
      error: accessDenied('Repair suggestion denied.'),
      message: /couldn't suggest|access denied/i,
      action: 'Suggest repairs',
      success: KNOWLEDGE_REPAIRS,
      result: KNOWLEDGE_REPAIR.title,
      expected: [[{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', ...{ limit: 10 } }]],
    },
    {
      method: 'knowledge.repair.suggest',
      panel: 'Manager' as const,
      kind: 'failed',
      privateText: 'Repair suggestion failed.',
      error: operationFailed('Repair suggestion failed.'),
      message: /couldn't suggest/i,
      action: 'Suggest repairs',
      success: KNOWLEDGE_REPAIRS,
      result: KNOWLEDGE_REPAIR.title,
      expected: [[{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', ...{ limit: 10 } }]],
    },
    {
      method: 'knowledge.health.check',
      panel: 'Manager' as const,
      kind: 'failed',
      privateText: 'Health rejected.',
      error: operationFailed('Health rejected.'),
      message: /couldn't check|couldn't inspect/i,
      action: 'Check health',
      success: KNOWLEDGE_HEALTH,
      result: KNOWLEDGE_HEALTH.summary,
      expected: [[{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201', ...{ limit: 10 } }]],
    },
  ])('scopes a $kind $method retry to the $panel panel', async (testCase) => {
    const user = userEvent.setup();
    const method = vi
      .fn()
      .mockRejectedValueOnce(testCase.error)
      .mockResolvedValue(testCase.success);
    const seed = Object.fromEntries(
      Object.entries('seed' in testCase ? (testCase.seed ?? {}) : {}).map(([name, value]) => [
        name,
        vi.fn().mockResolvedValue(value),
      ])
    );
    renderApp(
      '/knowledge',
      makeClient({
        app: {
          ...seed,
          [testCase.method]: method,
        },
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    const panel = knowledgePanel(testCase.panel);
    if ('fields' in testCase && testCase.fields) {
      await fillKnowledgeFields(user, panel, [...testCase.fields]);
    }
    if ('action' in testCase && testCase.action) {
      await user.click(within(panel).getByRole('button', { name: testCase.action }));
    }
    await waitFor(() => expect(method).toHaveBeenCalledTimes(1));
    await retryScopedAlert(user, panel, testCase.message, testCase.privateText);
    await waitFor(() => expect(method).toHaveBeenCalledTimes(2));
    expect(method.mock.calls[0]).toEqual(testCase.expected[0]);
    expect(method.mock.calls[1]).toEqual(method.mock.calls[0]);
    await proveScopedRetrySettled(panel, testCase.result);
  });

  it('does not keep Workspace A Knowledge drafts submit-capable after switching to Workspace B', async ({
    signal,
  }) => {
    const user = setupKnowledgeUser(signal);
    const registerKnowledgeSource = vi.fn();
    const retrieveKnowledge = vi.fn();
    const prepareKnowledgeContext = vi.fn();
    const answerKnowledgeManager = vi.fn();
    renderApp(
      '/knowledge',
      makeClient({
        core: {},
        app: {
          'knowledge.answer': answerKnowledgeManager,
          'knowledge.context.prepare': prepareKnowledgeContext,
          'knowledge.source.register': registerKnowledgeSource,
          'knowledge.retrieval': retrieveKnowledge,
        },

        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    await fillKnowledgeWorkspaceDrafts(user);
    for (const item of KNOWLEDGE_DRAFT_WRITES) {
      expect(
        within(knowledgePanel(item.panel)).getByRole('button', { name: item.action })
      ).toBeEnabled();
    }

    signal.throwIfAborted();
    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    for (const item of KNOWLEDGE_DRAFT_WRITES) {
      const button = within(knowledgePanel(item.panel)).getByRole('button', { name: item.action });
      expect(button).toBeDisabled();
      await user.click(button);
    }
    expect(registerKnowledgeSource).not.toHaveBeenCalled();
    expect(retrieveKnowledge).not.toHaveBeenCalled();
    expect(prepareKnowledgeContext).not.toHaveBeenCalled();
    expect(answerKnowledgeManager).not.toHaveBeenCalled();
  });

  it('does not keep a Workspace A Add knowledge draft submit-capable after switching to Workspace B', async () => {
    const user = userEvent.setup();
    const createKnowledge = vi.fn();
    renderApp(
      '/knowledge',
      makeClient({
        core: { 'knowledge.notebook.create': createKnowledge },

        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    await screen.findByText(/No notebook pages yet/i);
    await user.click(screen.getByRole('button', { name: 'Add knowledge' }));
    await user.click(screen.getByRole('textbox', { name: 'Title' }));
    await user.paste('Prefer concise memos');
    await user.click(screen.getByRole('textbox', { name: 'Content' }));
    await user.paste('Keep it short.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Prefer concise memos')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Keep it short.')).not.toBeInTheDocument();
    const save = screen.queryByRole('button', { name: 'Save' });
    if (save) {
      expect(save).toBeDisabled();
      await user.click(save);
    }
    expect(callsOn(createKnowledge, WORKSPACE_B.id)).toHaveLength(0);
    expect(createKnowledge).not.toHaveBeenCalled();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    expect(await screen.findByDisplayValue('Prefer concise memos')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Keep it short.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(callsOn(createKnowledge, WORKSPACE_A.id)).toHaveLength(1));
    expect(callsOn(createKnowledge, WORKSPACE_B.id)).toHaveLength(0);
  });

  it('keeps an in-flight Workspace A Knowledge write attributed to A without resetting Workspace B drafts', async () => {
    const user = userEvent.setup();
    const pendingRegister = deferred<{
      source: typeof REGISTERED_SOURCE;
      derivedRepresentations: [];
    }>();
    const registerKnowledgeSource = vi.fn().mockReturnValue(pendingRegister.promise);
    const listKnowledgeSources = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({
          items: workspaceId === WORKSPACE_A.id ? [KNOWLEDGE_SOURCE] : [],
        })
      );
    renderApp(
      '/knowledge',
      makeClient({
        core: {},
        app: {
          'knowledge.source.list': listKnowledgeSources,
          'knowledge.source.register': registerKnowledgeSource,
        },

        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    const sources = knowledgePanel('Sources');
    await selectListedOption(user, sources, 'Source kind', SOURCE_KIND_OPTION);
    await fillKnowledgeFields(user, sources, [
      ['Source title', REGISTER_SOURCE_INPUT.title],
      ['Source content', REGISTER_SOURCE_INPUT.content],
    ]);
    await user.click(within(sources).getByRole('button', { name: 'Register source' }));
    await waitFor(() => expect(registerKnowledgeSource).toHaveBeenCalledTimes(1));
    expect(registerKnowledgeSource).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WORKSPACE_A.id, title: REGISTER_SOURCE_INPUT.title })
    );

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    await waitFor(() =>
      expect(callsOn(listKnowledgeSources, WORKSPACE_B.id).length).toBeGreaterThan(0)
    );
    const sourcesAfterSwitch = knowledgePanel('Sources');
    const titleField = within(sourcesAfterSwitch).getByRole('textbox', { name: 'Source title' });
    const contentField = within(sourcesAfterSwitch).getByRole('textbox', {
      name: 'Source content',
    });
    expect(titleField).toBeEnabled();
    expect(contentField).toBeEnabled();
    await selectListedOption(user, sourcesAfterSwitch, 'Source kind', SOURCE_KIND_OPTION);
    await fillKnowledgeFields(user, sourcesAfterSwitch, [
      ['Source title', WORKSPACE_B_SOURCE_DRAFT.title],
      ['Source content', WORKSPACE_B_SOURCE_DRAFT.content],
    ]);
    expect(callsOn(listKnowledgeSources, WORKSPACE_A.id)).toHaveLength(1);
    await user.click(within(sourcesAfterSwitch).getByRole('button', { name: 'Register source' }));
    expect(callsOn(registerKnowledgeSource, WORKSPACE_B.id)).toHaveLength(0);

    pendingRegister.resolve({ source: REGISTERED_SOURCE, derivedRepresentations: [] });
    await waitFor(() => expect(callsOn(listKnowledgeSources, WORKSPACE_A.id)).toHaveLength(2));
    expect(registerKnowledgeSource).toHaveBeenCalledTimes(1);
    expect(callsOn(registerKnowledgeSource, WORKSPACE_A.id)).toHaveLength(1);
    expect(callsOn(registerKnowledgeSource, WORKSPACE_B.id)).toHaveLength(0);
    expect(callsOn(listKnowledgeSources, WORKSPACE_A.id)).toHaveLength(2);
    expect(
      within(knowledgePanel('Sources')).getByRole('textbox', { name: 'Source title' })
    ).toHaveValue(WORKSPACE_B_SOURCE_DRAFT.title);
    expect(
      within(knowledgePanel('Sources')).getByRole('textbox', { name: 'Source content' })
    ).toHaveValue(WORKSPACE_B_SOURCE_DRAFT.content);
    expect(
      within(knowledgePanel('Sources')).getByRole('button', { name: /Source kind$/i })
    ).toHaveTextContent(SOURCE_KIND_OPTION);
    await waitFor(() =>
      expect(
        within(knowledgePanel('Sources')).getByRole('button', { name: 'Register source' })
      ).toBeEnabled()
    );
  });

  it.each([
    {
      operation: 'update' as const,
      echo: 'Mutation response must not become visible',
      settled: [UPDATED_KNOWLEDGE_LIST_PAGE],
    },
    {
      operation: 'delete' as const,
      echo: undefined,
      settled: [] as (typeof KNOWLEDGE_LIST_PAGE)[],
    },
  ])(
    'rereads only the Workspace A knowledge query when an in-flight A $operation completes in B',
    async (testCase) => {
      const user = userEvent.setup();
      const pending = deferred<unknown>();
      const authoritativeA = deferred<{
        knowledgeBaseId: string;
        notebookRevision: string;
        pages: (typeof KNOWLEDGE_LIST_PAGE)[];
      }>();
      let aReads = 0;
      let bReads = 0;
      const listKnowledge = vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
          if (workspaceId === WORKSPACE_B.id) {
            bReads += 1;
            return Promise.resolve({
              knowledgeBaseId: WORKSPACE_B_KNOWLEDGE_BASE_ID,
              notebookRevision: 'notebook-fixture-revision',
              pages:
                bReads > 1
                  ? [
                      knowledgeNotebookPageWithEdits(KNOWLEDGE_LIST_PAGE_B, {
                        title: 'B must not reread after A settlement',
                      }),
                    ]
                  : [KNOWLEDGE_LIST_PAGE_B],
            });
          }
          aReads += 1;
          if (aReads > 1) return authoritativeA.promise;
          return Promise.resolve({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          });
        });
      const mutation = vi.fn().mockReturnValue(pending.promise);
      renderApp(
        '/knowledge',
        makeClient({
          core: {
            'knowledge.notebook.list': listKnowledge,
            [testCase.operation === 'update'
              ? 'knowledge.notebook.update'
              : 'knowledge.notebook.delete']: mutation,
          },

          operations: {
            'workspace.list': vi.fn().mockResolvedValue({
              items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
        })
      );
      if (testCase.operation === 'update') {
        await user.click(
          await screen.findByRole('button', { name: `Edit ${KNOWLEDGE_ENTRY.title}` })
        );
        const title = screen.getByRole('textbox', { name: 'Title' });
        await user.clear(title);
        await user.click(title);
        await user.paste('Prefer concise release notes');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
      } else {
        await user.click(
          await screen.findByRole('button', { name: `Remove ${KNOWLEDGE_ENTRY.title}` })
        );
        await user.click(
          within(await screen.findByRole('dialog', { name: 'Remove knowledge' })).getByRole(
            'button',
            { name: 'Remove' }
          )
        );
      }
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
      expect(mutation.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_A.id);

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      expect(
        await screen.findByRole('heading', { level: 1, name: 'Knowledge' })
      ).toBeInTheDocument();
      expect(await screen.findByText(KNOWLEDGE_ENTRY_B.title)).toBeInTheDocument();
      expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
      await fillWorkspaceBSourceDraft(user);
      const aReadsBefore = callsOn(listKnowledge, WORKSPACE_A.id).length;
      const bReadsBefore = callsOn(listKnowledge, WORKSPACE_B.id).length;
      pending.resolve(
        testCase.operation === 'update' ? { ...KNOWLEDGE_ENTRY, title: testCase.echo } : undefined
      );
      await waitFor(() =>
        expect(listKnowledge.mock.calls.length).toBeGreaterThan(aReadsBefore + bReadsBefore)
      );
      expect(callsOn(listKnowledge, WORKSPACE_A.id)).toHaveLength(aReadsBefore + 1);
      expect(callsOn(listKnowledge, WORKSPACE_B.id)).toHaveLength(bReadsBefore);
      expect(screen.getByText(KNOWLEDGE_ENTRY_B.title)).toBeInTheDocument();
      expect(screen.queryByText('B must not reread after A settlement')).not.toBeInTheDocument();
      if (testCase.echo) {
        expect(screen.queryByText(testCase.echo)).not.toBeInTheDocument();
      }
      expectWorkspaceBSourceDraftRetained();

      authoritativeA.resolve({
        knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
        notebookRevision: 'notebook-fixture-revision',
        pages: testCase.settled,
      });
      expect(screen.getByText(KNOWLEDGE_ENTRY_B.title)).toBeInTheDocument();
      expectWorkspaceBSourceDraftRetained();
      expect(callsOn(listKnowledge, WORKSPACE_B.id)).toHaveLength(bReadsBefore);
      expect(callsOn(mutation, WORKSPACE_B.id)).toHaveLength(0);

      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
      if (testCase.operation === 'update') {
        expect(await screen.findByText(UPDATED_KNOWLEDGE_ENTRY.title)).toBeInTheDocument();
        expect(screen.getByText(UPDATED_KNOWLEDGE_ENTRY.content)).toBeInTheDocument();
        expect(screen.queryByText(testCase.echo ?? '')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
      } else {
        expect(await screen.findByText(/No notebook pages yet/i)).toBeInTheDocument();
        expect(screen.queryByText(KNOWLEDGE_ENTRY.title)).not.toBeInTheDocument();
      }
    }
  );

  it('rereads only the Workspace A attention query when an in-flight A proposal decision completes in B', async () => {
    const user = userEvent.setup();
    const pendingDecision = deferred<unknown>();
    const authoritativeA = deferred<{ items: unknown[] }>();
    let aReads = 0;
    const listHumanAttention = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE_B.id) {
          return Promise.resolve({ items: [KNOWLEDGE_PROPOSAL_ROW_B] });
        }
        aReads += 1;
        if (aReads > 1) return authoritativeA.promise;
        return Promise.resolve({ items: [KNOWLEDGE_PROPOSAL_ROW] });
      });
    const submitKnowledgeProposalDecision = vi.fn().mockReturnValue(pendingDecision.promise);
    renderApp(
      '/knowledge',
      makeClient({
        core: {},
        app: { 'knowledge.proposal.decide': submitKnowledgeProposalDecision },

        operations: {
          'attention.list': listHumanAttention,

          'workspace.list': vi.fn().mockResolvedValue({
            items: [WORKSPACE_A, WORKSPACE_B].map((workspace) => ({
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
      })
    );
    await inspectKnowledgeProposal(user);
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(submitKnowledgeProposalDecision).toHaveBeenCalledTimes(1));
    expect(submitKnowledgeProposalDecision.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_A.id);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    expect(await screen.findByText(KNOWLEDGE_PROPOSAL_ROW_B.title)).toBeInTheDocument();
    expect(screen.queryByText(KNOWLEDGE_PROPOSAL_ROW.title)).not.toBeInTheDocument();
    await fillWorkspaceBSourceDraft(user);
    const aReadsBefore = callsOn(listHumanAttention, WORKSPACE_A.id).length;
    const bReadsBefore = callsOn(listHumanAttention, WORKSPACE_B.id).length;
    pendingDecision.resolve({ review: { decision: 'accepted' } });
    await waitFor(() =>
      expect(listHumanAttention.mock.calls.length).toBeGreaterThan(aReadsBefore + bReadsBefore)
    );
    expect(callsOn(listHumanAttention, WORKSPACE_A.id)).toHaveLength(aReadsBefore + 1);
    expect(callsOn(listHumanAttention, WORKSPACE_B.id)).toHaveLength(bReadsBefore);
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW_B.title)).toBeInTheDocument();
    expectWorkspaceBSourceDraftRetained();

    authoritativeA.resolve({ items: [] });
    expect(screen.getByText(KNOWLEDGE_PROPOSAL_ROW_B.title)).toBeInTheDocument();
    expectWorkspaceBSourceDraftRetained();
    expect(callsOn(listHumanAttention, WORKSPACE_B.id)).toHaveLength(bReadsBefore);
    expect(callsOn(submitKnowledgeProposalDecision, WORKSPACE_B.id)).toHaveLength(0);

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText(KNOWLEDGE_PROPOSAL_ROW.title)).not.toBeInTheDocument()
    );
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
  });

  it.each([
    { name: 'after A→B→A', mode: 'switch' as const },
    { name: 'after leave-and-return', mode: 'remount' as const },
  ])('rereads Sources and Indexes $name', async ({ mode }) => {
    const user = userEvent.setup();
    const reads = knowledgeAuthorityReads(mode);
    const { listKnowledgeSources, readKnowledgeIndexes } = reads;
    renderApp(
      '/knowledge',
      makeClient({
        core: {},
        app: {
          'knowledge.source.list': listKnowledgeSources,
          'knowledge.indexes': readKnowledgeIndexes,
        },

        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: (mode === 'switch' ? [WORKSPACE_A, WORKSPACE_B] : [WORKSPACE_A]).map(
              (workspace) => ({
                membershipStatus: 'active' as const,
                accessCause: 'membership' as const,
                workspace,
                isOwner: true,
                membershipRevision: 1,
                ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
                registryRevision: 1,
              })
            ),
          }),
        },
      })
    );

    const first = reads.catalog(WORKSPACE_A.id).current;
    await screen.findByRole('button', { name: 'Maintain' });
    openKnowledgeMaintain();
    expect(await screen.findByText(first.source)).toBeInTheDocument();
    expect(callsOn(listKnowledgeSources, WORKSPACE_A.id)).toHaveLength(1);
    expect(callsOn(readKnowledgeIndexes, WORKSPACE_A.id)).toHaveLength(1);

    reads.generation.current = 1;
    if (mode === 'switch') {
      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
      const workspaceB = reads.catalog(WORKSPACE_B.id).current;
      openKnowledgeMaintain();
      expect(await screen.findByText(workspaceB.source)).toBeInTheDocument();
      act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_A.id }));
    } else {
      await user.click(screen.getByRole('button', { name: 'Artifacts' }));
      expect(
        await screen.findByRole('heading', { level: 1, name: 'Artifacts' })
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Knowledge' }));
    }

    await waitFor(() => {
      expect(callsOn(listKnowledgeSources, WORKSPACE_A.id)).toHaveLength(2);
      expect(callsOn(readKnowledgeIndexes, WORKSPACE_A.id)).toHaveLength(2);
    });
    const second = reads.catalog(WORKSPACE_A.id).current;
    await screen.findByRole('button', { name: 'Maintain' });
    openKnowledgeMaintain();
    expect(await screen.findByText(second.source)).toBeInTheDocument();
  });

  it.each([
    {
      method: 'knowledge.source.register',
      panel: 'Sources' as const,
      action: 'Register source',
      message: /couldn't load/i,
      selects: [{ name: 'Source kind', option: SOURCE_KIND_OPTION }],
      fields: [
        ['Source title', REGISTER_SOURCE_INPUT.title],
        ['Source content', REGISTER_SOURCE_INPUT.content],
      ] as const,
      success: {
        source: { ...REGISTERED_SOURCE, title: 'Mutation source must not become visible' },
        derivedRepresentations: [],
      },
      owner: {
        method: 'knowledge.source.list' as const,
        initial: { items: [KNOWLEDGE_SOURCE] },
        after: { items: [KNOWLEDGE_SOURCE, REGISTERED_SOURCE] },
      },
      result: REGISTERED_SOURCE.title,
      echo: 'Mutation source must not become visible',
      clearedSelects: [{ name: 'Source kind' }],
      clearedFields: [
        ['Source title', ''],
        ['Source content', ''],
      ] as const,
      nextSelects: [{ name: 'Source kind', option: NEXT_SOURCE_KIND_OPTION }],
      nextFields: [
        ['Source title', NEXT_REGISTER_SOURCE_INPUT.title],
        ['Source content', NEXT_REGISTER_SOURCE_INPUT.content],
      ] as const,
      nextExpected: [
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          kind: NEXT_REGISTER_SOURCE_INPUT.kind,
          title: NEXT_REGISTER_SOURCE_INPUT.title,
          content: NEXT_REGISTER_SOURCE_INPUT.content,
        }),
      ],
    },
  ])(
    'locks a new $method submit after a successful write whose authoritative refetch rejects',
    async (testCase) => {
      const user = userEvent.setup();
      const method = vi.fn().mockResolvedValue(testCase.success);
      const owner = vi
        .fn()
        .mockResolvedValueOnce(testCase.owner.initial)
        .mockRejectedValueOnce(operationFailed('authoritative read failed'))
        .mockResolvedValue(testCase.owner.after);
      renderApp(
        '/knowledge',
        makeClient({
          app: {
            [testCase.owner.method]: owner,
            [testCase.method]: method,
          },
        })
      );

      expect(
        await screen.findByRole('heading', { level: 1, name: 'Knowledge' })
      ).toBeInTheDocument();
      const panel = knowledgePanel(testCase.panel);
      if ('selects' in testCase && testCase.selects) {
        for (const item of testCase.selects) {
          await selectListedOption(user, panel, item.name, item.option);
        }
      }
      if ('fields' in testCase && testCase.fields) {
        await fillKnowledgeFields(user, panel, [...testCase.fields]);
      }
      await user.click(within(panel).getByRole('button', { name: testCase.action }));
      await waitFor(() => expect(method).toHaveBeenCalledTimes(1));
      const firstRequestId = requestIdFromCall(method.mock.calls[0]);
      expect(typeof firstRequestId).toBe('string');
      await waitFor(() => expect(owner).toHaveBeenCalledTimes(2));

      const submit = within(panel).getByRole('button', { name: testCase.action });
      await waitFor(() => expect(submit).toBeDisabled());
      await user.click(submit);
      expect(method).toHaveBeenCalledTimes(1);
      expect(requestIdFromCall(method.mock.calls[0])).toBe(firstRequestId);

      await retryScopedAlert(user, panel, testCase.message, 'authoritative read failed');
      await waitFor(() => expect(owner).toHaveBeenCalledTimes(3));
      expect(method).toHaveBeenCalledTimes(1);
      expect(requestIdFromCall(method.mock.calls[0])).toBe(firstRequestId);
      await proveScopedRetrySettled(panel, testCase.result, testCase.echo);
      expectKnowledgeDraftCleared(panel, testCase.clearedFields, [...testCase.clearedSelects]);
      const settledSubmit = within(panel).getByRole('button', { name: testCase.action });
      expect(settledSubmit).toBeDisabled();
      await user.click(settledSubmit);
      expect(method).toHaveBeenCalledTimes(1);
      expect(requestIdFromCall(method.mock.calls[0])).toBe(firstRequestId);

      for (const item of testCase.nextSelects) {
        await selectListedOption(user, panel, item.name, item.option);
      }
      await fillKnowledgeFields(user, panel, [...testCase.nextFields]);
      const nextSubmit = within(panel).getByRole('button', { name: testCase.action });
      await waitFor(() => expect(nextSubmit).toBeEnabled());
      await user.click(nextSubmit);
      await waitFor(() => expect(method).toHaveBeenCalledTimes(2));
      const secondRequestId = requestIdFromCall(method.mock.calls[1]);
      expect(typeof secondRequestId).toBe('string');
      expect(secondRequestId).not.toBe(firstRequestId);
      expect(method.mock.calls[1]).toEqual(testCase.nextExpected);
    }
  );

  it.each([
    {
      method: 'knowledge.source.list',
      panel: 'Sources' as const,
      message: /couldn't load/i,
      privateText: 'source list failed.',
    },
    {
      method: 'knowledge.indexes',
      panel: 'Retrieval' as const,
      message: /couldn't load indexes/i,
      privateText: 'index read failed.',
    },
  ])('guards a failed $method query retry while the connection is failed', async (testCase) => {
    const user = userEvent.setup();
    const meta = vi.fn().mockResolvedValue({});
    const method = vi.fn().mockRejectedValue(operationFailed(testCase.privateText));
    const queryClient = renderApp(
      '/knowledge',
      makeClient({
        core: { meta },
        app: { [testCase.method]: method },
      })
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument();
    const panel = knowledgePanel(testCase.panel);
    const alert = await within(panel).findByRole('alert');
    expect(alert).toHaveTextContent(testCase.message);
    expect(alert).not.toHaveTextContent(testCase.privateText);
    expect(method).toHaveBeenCalledTimes(1);

    meta.mockRejectedValue(new Error('down'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['core', 'meta'] });
    });
    await waitFor(() => expect(screen.getByText(/Offline/i)).toBeInTheDocument());
    const retry = within(alert).getByRole('button', { name: /try again/i });
    expect(retry).toBeDisabled();
    await user.click(retry);
    expect(method).toHaveBeenCalledTimes(1);
    expect(method.mock.calls).toEqual([[{ workspaceId: WORKSPACE_A.id }]]);
  });
});

function welcomeClient(role: 'administrator' | 'member', workspaces: { items: unknown[] }) {
  return makeClient({
    operations: {
      'workspace.list': vi.fn().mockResolvedValue(workspaces),
      'credential.list': vi.fn().mockResolvedValue({
        items: [],
        canManageServerCredentials: role === 'administrator',
        canManageOperationsDelegation: false,
      }),
      'config.apply': vi.fn(),
    },
  });
}

async function expectWelcome(client: CoreClient, role: 'administrator' | 'member') {
  const main = await screen.findByRole('main', { name: 'Workspace' });
  const page = within(main);
  const create = await page.findByRole('link', { name: 'Create workspace' });
  expect(create).toHaveAttribute('href', '/settings/workspaces/new');
  expect(page.getByRole('heading', { name: 'Set up OpenKit' })).toBeInTheDocument();
  expect(main).toHaveTextContent('OpenKit is reachable');
  expect(main).toHaveTextContent('Create your first workspace');
  expect(page.queryByText(/^Ready$/i)).not.toBeInTheDocument();
  expect(main).not.toHaveTextContent(/ready for real work|Agent runtime connected/i);
  expect(main).not.toHaveTextContent(
    /Create a Worker agent|runtime\.file-create|create (?:a|an|the) (?:Agent manifest|agent file)/i
  );
  expect(client.operations['config.apply']).not.toHaveBeenCalled();

  // apps/web/README.md: first-run Server settings guidance belongs to administrators.
  for (const step of [
    'Connect an AI provider',
    'Connect a Host',
    'Prepare and activate the Worker environment',
    /Settings\s*→\s*Configuration/i,
    /default Worker/i,
    /Server settings/i,
  ]) {
    if (role === 'administrator') expect(main).toHaveTextContent(step);
    else expect(main).not.toHaveTextContent(step);
  }
  const links = page.getAllByRole('link');
  if (role === 'member') {
    expect(links).toHaveLength(1);
    expect(main).not.toHaveTextContent(
      /Prepare candidate|Review activation|Activate candidate|defaults\.defaultAgentId|agent_pi/
    );
    return;
  }

  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/settings/gateway',
    '/settings/hosts',
    '/settings/administration',
    '/settings/workspaces/new',
  ]);
  expect(links[0]).toHaveAccessibleName('Models and providers');
  expect(links[1]).toHaveAccessibleName('Hosts');
  expect(links[2]).toHaveAccessibleName('Open Administration');
  expect(main).toHaveTextContent(/Prepare candidate.*Review activation.*Activate candidate/);
  expect(main).toHaveTextContent(/defaults\.defaultAgentId\b[^.]*\bagent_pi\b/);
}

describe('First run (board 18)', () => {
  it('keeps the four administrator links during refresh and removes them on a change of access', async () => {
    const client = welcomeClient('administrator', { items: [] });
    const queries = renderApp('/first-run', client);
    await expectWelcome(client, 'administrator');
    const main = await screen.findByRole('main', { name: 'Workspace' });
    const member = {
      items: [],
      canManageServerCredentials: false,
      canManageOperationsDelegation: false,
    };
    const refresh = deferred<typeof member>();
    const list = vi.mocked(client.operations['credential.list']);
    list.mockClear().mockReturnValue(refresh.promise);
    await act(async () => {
      void queries.invalidateQueries({ queryKey: credentialsKey });
    });
    await waitFor(() => expect(list).toHaveBeenCalled());
    await expectWelcome(client, 'administrator');
    await act(async () => refresh.resolve(member));
    await waitFor(() => expect(within(main).getAllByRole('link')).toHaveLength(1));
    await expectWelcome(client, 'member');
  });

  it('restores first-run guidance when the user retries a failed connection', async () => {
    const user = userEvent.setup();
    const client = welcomeClient('member', { items: [] });
    vi.mocked(client.core.meta)
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('down'));
    renderApp('/first-run', client);
    const main = await screen.findByRole('main', { name: 'Workspace' });
    const page = within(main);
    const retry = await page.findByRole('button', { name: 'Retry' });
    expect(main).toHaveTextContent(/OpenKit is not connected/i);
    expect(screen.getAllByText(/Offline/i).length).toBeGreaterThan(0);
    expect(page.queryByRole('link', { name: 'Create workspace' })).not.toBeInTheDocument();
    await user.click(retry);
    await expectWelcome(client, 'member');
    expect(screen.queryByText(/OpenKit is not connected/i)).not.toBeInTheDocument();
  });

  it.each(['administrator', 'member'] as const)(
    'shows welcome guidance when connected with no workspaces as %s',
    async (role) => {
      const client = welcomeClient(role, { items: [] });
      renderApp('/first-run', client);
      await expectWelcome(client, role);
    }
  );

  it('offers a calm ready path when a workspace already exists', async () => {
    renderApp('/first-run', makeClient());
    expect(await screen.findByText(/You're set/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Overview/i })).not.toBeInTheDocument();
    const homeLink = screen
      .getAllByRole('link')
      .find((link) => link.getAttribute('href') === '/needs-you');
    expect(homeLink).toBeTruthy();
  });
});

describe('Archived threads', () => {
  it('a refused restore is not shown as a failed archive', async () => {
    const user = userEvent.setup();
    const thread = {
      id: 'th_00000000-0000-70d8-aa77-6b797e35dbcf',
      owner: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
      name: 'Launch notes',
      preview: 'Earlier plans',
      status: 'archived',
      createdAt: TIMESTAMP_OLD,
      updatedAt: TIMESTAMP_OLD,
    };
    const update = vi.fn().mockRejectedValue(await coreFailure(409, 'stale', 'Private refusal'));
    const client = makeClient({
      operations: {
        'thread.read': vi.fn().mockResolvedValue(thread),
        'thread.list': vi.fn().mockResolvedValue({ items: [thread] }),
        'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        'thread.update': update,
      },
    });
    renderApp('/workspace/archived', client);
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    const refusal = await screen.findByRole('alert');
    expect.soft(refusal).toHaveTextContent("Couldn't restore this thread.");
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: thread.name }));
    await screen.findByRole('heading', { name: thread.name });
    expect(screen.queryByText("Couldn't archive this thread.")).toBeNull();
    expect(update).toHaveBeenCalledOnce();
  });

  it('a Thread whose archiving has no answer cannot be restored at the same time', async () => {
    const user = userEvent.setup();
    const thread = {
      id: 'th_00000000-0000-70d8-aa77-6b797e35dbcf',
      owner: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
      name: 'Launch notes',
      preview: 'Launch notes',
      status: 'active',
      createdAt: TIMESTAMP_OLD,
      updatedAt: TIMESTAMP_OLD,
    };
    const other = {
      ...thread,
      id: 'th_00000000-0000-7784-9997-974e92b22f7c',
      name: 'Past conversation',
      status: 'archived',
    };
    const archive = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const update = vi.fn().mockResolvedValue(thread);
    const list = vi.fn(async () => ({
      items: [archive.mock.calls.length ? { ...thread, status: 'archived' } : thread, other],
    }));
    const client = makeClient({
      operations: {
        'thread.read': vi.fn().mockResolvedValue(thread),
        'thread.list': list,
        'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        'thread.archive': archive,
        'thread.update': update,
      },
    });
    renderApp(`/w/${WORKSPACE_A.id}/t/${thread.id}`, client);
    await user.click(await screen.findByRole('button', { name: 'More' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive thread' }));
    expect(await screen.findByText(unknownOutcome.archive)).toBeVisible();
    const first = structuredClone(archive.mock.calls[0]![0]);
    expect(first).toMatchObject({
      workspaceId: WORKSPACE_A.id,
      threadId: thread.id,
      requestId: expect.any(String),
    });
    await user.click(screen.getByRole('button', { name: 'Market research options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archived threads' }));
    await screen.findByRole('heading', { name: 'Archived threads' });
    await screen.findByRole('button', { name: thread.name });
    await screen.findByRole('button', { name: other.name });
    const buttons = screen.getAllByRole('button', { name: 'Restore' });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).toBeEnabled();
    expect(update).not.toHaveBeenCalled();
    await leaveChange(user);
    const restore = screen.getAllByRole('button', { name: 'Restore' })[0]!;
    expect(restore).toBeEnabled();
    await user.click(restore);
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]![0]).toMatchObject({
      workspaceId: WORKSPACE_A.id,
      threadId: thread.id,
      status: 'active',
      requestId: expect.any(String),
    });
    expect(update.mock.calls[0]![0].requestId).not.toBe(first.requestId);
    expect(archive).toHaveBeenCalledOnce();
  });

  it('lists selected-Workspace archived Threads and restores through updateThread', async () => {
    const user = userEvent.setup();
    const archivedThread = {
      id: 'th_00000000-0000-70d8-aa77-6b797e35dbcf',
      owner: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
      name: 'Past conversation',
      preview: 'Archived conversation',
      status: 'archived' as const,
      createdAt: TIMESTAMP_OLD,
      updatedAt: TIMESTAMP_OLD,
    };
    const previewOnlyThread = {
      id: 'th_00000000-0000-7784-9997-974e92b22f7c',
      owner: { kind: 'workspace', workspaceId: WORKSPACE_A.id },
      name: null,
      preview: 'Preview-only conversation',
      status: 'archived' as const,
      createdAt: TIMESTAMP_OLD,
      updatedAt: TIMESTAMP_OLD,
    };
    const updateThread = vi.fn().mockResolvedValue({ ...archivedThread, status: 'active' });
    const client = makeClient({
      operations: {
        'thread.list': vi.fn().mockResolvedValue({ items: [archivedThread, previewOnlyThread] }),
        'thread.update': updateThread,
      },
      core: {},
    });
    renderApp('/workspace/archived', client);

    expect(await screen.findByRole('heading', { name: 'Archived threads' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Past conversation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview-only conversation' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('main', { name: 'Workspace' })).queryByRole('button', {
        name: 'Assistant',
      })
    ).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Restore' })[0]!);
    await waitFor(() =>
      expect(updateThread).toHaveBeenCalledWith({
        workspaceId: WORKSPACE_A.id,
        threadId: archivedThread.id,
        requestId: expect.any(String),
        status: 'active',
      })
    );
  });
});

const CREATED_WORKSPACE = {
  id: 'ws_00000000-0000-7d43-b70e-4865c8f2a794',
  name: 'Launch prep',
  kind: 'general' as const,
  status: 'active' as const,
  counts: WORKSPACE_COUNTS,
  createdAt: TIMESTAMP_NEW,
  updatedAt: TIMESTAMP_NEW,
};
function admissions(...workspaces: (typeof WORKSPACE_A | typeof CREATED_WORKSPACE)[]) {
  return {
    items: workspaces.map((workspace) => ({
      membershipStatus: 'active' as const,
      accessCause: 'membership' as const,
      workspace,
      isOwner: true,
      membershipRevision: 1,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      registryRevision: 1,
    })),
  };
}

describe('New workspace (board 07)', () => {
  it('creates a workspace from the form', async () => {
    const user = userEvent.setup();
    const createWorkspace = vi.fn().mockResolvedValue({
      id: 'ws_00000000-0000-7d43-b70e-4865c8f2a794',
      name: 'Launch prep',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: TIMESTAMP_NEW,
      updatedAt: TIMESTAMP_NEW,
    });
    const client = makeClient({
      operations: { 'workspace.create': createWorkspace },
      core: {},
    });
    renderApp('/settings/workspaces/new', client);
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Launch prep');
    await user.click(screen.getByRole('button', { name: /Create workspace/i }));
    await waitFor(() =>
      expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ name: 'Launch prep' }))
    );
  });

  // A-web-late-answer-D4
  it('shows a late creation with its own Try again beside the refusal of the next one', async () => {
    const user = userEvent.setup();
    const late = deferred<unknown>();
    const create = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockRejectedValue(await coreFailure(400, 'invalid_request', 'Invalid request.'));
    const list = vi.fn().mockResolvedValue(admissions(WORKSPACE_A));
    renderApp(
      '/settings/workspaces/new',
      makeClient({ operations: { 'workspace.create': create, 'workspace.list': list } })
    );
    const name = () => screen.getByRole('textbox', { name: 'Name' });
    const submit = () => screen.getByRole('button', { name: 'Create workspace' });
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'First');
    await pressPastDeadline(submit());
    await leaveChange(user);
    await user.clear(name());
    await user.type(name(), 'Second');
    await user.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    const refusal = await screen.findByText("Couldn't create that workspace.");

    list.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => late.resolve(CREATED_WORKSPACE));
    await screen.findByText(failedResultRead);
    expect(refusal).toBeVisible();
    expect(name()).toHaveValue('Second');
    list.mockResolvedValue(admissions(WORKSPACE_A, CREATED_WORKSPACE));
    await retryResultRead(user);
    await waitFor(() => expect(screen.queryByText(failedResultRead)).toBeNull());
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(name()).toHaveValue('Second');
    expect(create).toHaveBeenCalledTimes(2);
  });

  // A-web-late-answer-D5
  it('offers the read again when only the earlier Workspace list could be shown after a creation', async () => {
    const user = userEvent.setup();
    const create = vi.fn().mockResolvedValue(CREATED_WORKSPACE);
    const list = vi.fn().mockResolvedValue(admissions(WORKSPACE_A));
    renderApp(
      '/settings/workspaces/new',
      makeClient({ operations: { 'workspace.create': create, 'workspace.list': list } })
    );
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Launch prep');
    await screen.findByRole('button', { name: WORKSPACE_A.name });
    list.mockRejectedValue(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    await screen.findByText(failedResultRead);
    list.mockResolvedValue(admissions(WORKSPACE_A, CREATED_WORKSPACE));
    await retryResultRead(user);
    await waitFor(() =>
      expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(CREATED_WORKSPACE.id)
    );
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull());
    expect(create).toHaveBeenCalledOnce();
  });
});

describe('Archived Workspace Knowledge read-only posture', () => {
  it('withholds Add knowledge and page write controls on an archived Workspace while keeping reading, notebook history, and listed Source views available', async () => {
    const user = userEvent.setup();
    const archivedWorkspace = { ...WORKSPACE_A, status: 'archived' as const };
    const archivedAdmission = {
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
    };

    useWorkspaceStore.setState({ currentWorkspaceId: archivedWorkspace.id });
    renderApp(
      '/knowledge',
      makeClient({
        operations: {
          'workspace.list': vi.fn().mockResolvedValue(archivedAdmission),
        },
      })
    );
    const main = await screen.findByRole('main', { name: 'Workspace' });
    expect(await within(main).findByText('No notebook pages')).toBeInTheDocument();
    expect(within(main).getByText('This Workspace is archived, read only.')).toBeInTheDocument();
    expect(within(main).queryByText(/Add a notebook page/i)).not.toBeInTheDocument();
    expect(within(main).queryByRole('button', { name: 'Add knowledge' })).not.toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Notebook history' })).toBeInTheDocument();

    document.body.innerHTML = '';
    useWorkspaceStore.setState({ currentWorkspaceId: archivedWorkspace.id });
    const registerKnowledgeSource = vi.fn();
    const readKnowledgeSource = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Temporary source read failure.'))
      .mockResolvedValueOnce({
        source: KNOWLEDGE_SOURCE,
        derivedRepresentations: [SOURCE_DERIVED_REPRESENTATION],
      });
    renderApp(
      '/knowledge',
      makeClient({
        core: {
          'knowledge.notebook.list': vi.fn().mockResolvedValue({
            knowledgeBaseId: WORKSPACE_A_KNOWLEDGE_BASE_ID,
            notebookRevision: 'notebook-fixture-revision',
            pages: [KNOWLEDGE_LIST_PAGE],
          }),
        },
        app: {
          'knowledge.source.list': vi.fn().mockResolvedValue({ items: [KNOWLEDGE_SOURCE] }),
          'knowledge.source.read': readKnowledgeSource,
          'knowledge.source.register': registerKnowledgeSource,
        },
        operations: {
          'workspace.list': vi.fn().mockResolvedValue(archivedAdmission),
        },
      })
    );
    const populatedMain = await screen.findByRole('main', { name: 'Workspace' });
    expect(
      await within(populatedMain).findByText('Write in English; keep answers concise')
    ).toBeInTheDocument();
    expect(
      within(populatedMain).queryByRole('button', { name: 'Add knowledge' })
    ).not.toBeInTheDocument();
    expect(
      within(populatedMain).queryByRole('button', { name: /^Edit /i })
    ).not.toBeInTheDocument();
    expect(
      within(populatedMain).queryByRole('button', { name: /^Remove /i })
    ).not.toBeInTheDocument();
    expect(
      within(populatedMain).getByRole('button', { name: /^Details for /i })
    ).toBeInTheDocument();

    openKnowledgeMaintain();
    const sources = knowledgePanel('Sources');
    expect(await within(sources).findByText(KNOWLEDGE_SOURCE.title)).toBeInTheDocument();
    expect(within(sources).getByLabelText('Source title')).toBeDisabled();
    expect(within(sources).getByLabelText('Source content')).toBeDisabled();
    expect(within(sources).getByRole('button', { name: 'Register source' })).toBeDisabled();
    expect(registerKnowledgeSource).not.toHaveBeenCalled();

    const viewButton = within(sources).getByRole('button', {
      name: `View ${KNOWLEDGE_SOURCE.title}`,
    });
    expect(viewButton).toBeEnabled();
    await user.click(viewButton);
    expect(await within(sources).findByText("Couldn't load that source.")).toBeInTheDocument();
    const retryRead = within(sources).getByRole('button', { name: 'Try again' });
    expect(retryRead).toBeEnabled();
    await user.click(retryRead);
    expect(await within(sources).findByText('Text')).toBeInTheDocument();
    expect(readKnowledgeSource).toHaveBeenCalledTimes(2);
    expect(readKnowledgeSource).toHaveBeenNthCalledWith(1, {
      workspaceId: archivedWorkspace.id,
      sourceId: KNOWLEDGE_SOURCE.id,
    });
    expect(readKnowledgeSource).toHaveBeenNthCalledWith(2, {
      workspaceId: archivedWorkspace.id,
      sourceId: KNOWLEDGE_SOURCE.id,
    });
  });
});
