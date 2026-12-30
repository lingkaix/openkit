import { KnowledgeSourceIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  ApplyKnowledgeSchemaRequestSchema,
  KnowledgeRetrievalResponseSchema,
  PreviewKnowledgeSchemaRequestSchema,
  RegisterKnowledgeSourceRequestSchema,
  RetrieveKnowledgeRequestSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  ReverseKnowledgeProposalRequestSchema,
  ReverseKnowledgeProposalResponseSchema,
  SubmitKnowledgeProposalDecisionRequestSchema,
  SubmitKnowledgeProposalDecisionResponseSchema,
} from './action-center.js';
import {
  KnowledgeAskRequestSchema,
  KnowledgeAskResponseSchema,
  KnowledgeMaintainRequestSchema,
  KnowledgeMaintenanceResponseSchema,
  KnowledgeTellRequestSchema,
} from './knowledge-agent.js';
import {
  KnowledgeDerivedIndexesResponseSchema,
  KnowledgeManagerAnswerRequestSchema,
  KnowledgeManagerAnswerResponseSchema,
  KnowledgeManagerDraftProposalRequestSchema,
  KnowledgeManagerDraftProposalResponseSchema,
  KnowledgeManagerHealthCheckRequestSchema,
  KnowledgeManagerHealthCheckResponseSchema,
  KnowledgeManagerPrepareContextRequestSchema,
  KnowledgeManagerPrepareContextResponseSchema,
  KnowledgeManagerSuggestRepairRequestSchema,
  KnowledgeManagerSuggestRepairResponseSchema,
  ListKnowledgeSourcesResponseSchema,
  ReadKnowledgeSourceResponseSchema,
  RegisterKnowledgeSourceResponseSchema,
} from './knowledge-manager.js';
import {
  CreateKnowledgeNotebookPageRequestSchema,
  DeleteKnowledgeNotebookPageRequestSchema,
  ListKnowledgeNotebookResponseSchema,
  UpdateKnowledgeNotebookRequestSchema,
  UpdateKnowledgeNotebookResponseSchema,
} from './knowledge-notebook.js';
import {
  KnowledgeNotebookDiffRequestSchema,
  KnowledgeNotebookDiffResponseSchema,
  KnowledgeNotebookHistoryRequestSchema,
  KnowledgeNotebookHistoryResponseSchema,
  RestoreKnowledgeNotebookRequestSchema,
  RestoreKnowledgeNotebookResponseSchema,
} from './knowledge-notebook-history.js';
import {
  ReadKnowledgeProposalRequestSchema,
  ReadKnowledgeProposalResponseSchema,
} from './knowledge-proposal-preview.js';
import {
  ApplyKnowledgeSchemaResponseSchema,
  PreviewKnowledgeSchemaResponseSchema,
} from './knowledge-schema.js';
import {
  ListNotebookMasksRequestSchema,
  ListWorkspaceNotebookMasksResponseSchema,
  MaskNotebookPageRequestSchema,
  MaskWorkspaceNotebookPageResponseSchema,
  UnmaskNotebookPagesRequestSchema,
  UnmaskWorkspaceNotebookPagesResponseSchema,
} from './knowledge-suppressions.js';
import type { OperationDefinition } from './operation-contract.js';

/** Credentials already used by the public Workspace, Thread and Turn families. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

const workspaceSelector = { workspaceId: WorkspaceIdSchema };

/** Sole public contracts for the governed Knowledge family, including its request-scoped Manager views. */
export const KNOWLEDGE_OPERATION_DEFINITIONS = {
  'knowledge.ask': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Ask the Knowledge Manager one bounded question in the current Workspace query context.',
    inputSchema: KnowledgeAskRequestSchema,
    outputSchema: KnowledgeAskResponseSchema,
    credentials: [...publicCredentials, 'worker-package'],
    target: { kind: 'workspace' },
  },
  'knowledge.tell': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Give information and Source references to one bounded Knowledge Manager maintenance run.',
    inputSchema: KnowledgeTellRequestSchema,
    outputSchema: KnowledgeMaintenanceResponseSchema,
    credentials: [...publicCredentials, 'worker-package'],
    target: { kind: 'workspace' },
  },
  'knowledge.maintain': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Request one bounded fixed-base Knowledge Manager maintenance run.',
    inputSchema: KnowledgeMaintainRequestSchema,
    outputSchema: KnowledgeMaintenanceResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.answer': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Answer one bounded question from governed Workspace Knowledge.',
    inputSchema: KnowledgeManagerAnswerRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeManagerAnswerResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.source.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List registered Workspace Knowledge Sources.',
    inputSchema: z.object({ ...workspaceSelector }).strict(),
    outputSchema: ListKnowledgeSourcesResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.source.register': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Register one explicit Knowledge Source and captured text material.',
    inputSchema: RegisterKnowledgeSourceRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: RegisterKnowledgeSourceResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.source.read': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one scoped Knowledge Source and its derived metadata.',
    inputSchema: z.object({ ...workspaceSelector, sourceId: KnowledgeSourceIdSchema }).strict(),
    outputSchema: ReadKnowledgeSourceResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.indexes': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read rebuildable Knowledge indexes from their file-backed owner.',
    inputSchema: z.object({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeDerivedIndexesResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.retrieval': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      "Retrieve governed, source-qualified Knowledge candidates in the trusted query context. Continuation follows the current ranking; rows can shift if the index changes between calls, and results stay limited to the caller's current admission.",
    inputSchema: RetrieveKnowledgeRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeRetrievalResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.context.prepare': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Prepare bounded Knowledge selection material with its query-owned trace reference when present.',
    inputSchema: KnowledgeManagerPrepareContextRequestSchema.extend({
      ...workspaceSelector,
    }).strict(),
    outputSchema: KnowledgeManagerPrepareContextResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.proposal.draft': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Draft one pending source-verified Knowledge Proposal.',
    inputSchema: KnowledgeManagerDraftProposalRequestSchema.extend({
      ...workspaceSelector,
    }).strict(),
    outputSchema: KnowledgeManagerDraftProposalResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.repair.suggest': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Suggest bounded review-required repairs without applying them.',
    inputSchema: KnowledgeManagerSuggestRepairRequestSchema.extend({
      ...workspaceSelector,
    }).strict(),
    outputSchema: KnowledgeManagerSuggestRepairResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.health.check': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Inspect Knowledge health without applying or scheduling work.',
    inputSchema: KnowledgeManagerHealthCheckRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeManagerHealthCheckResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.proposal.read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read the exact saved Proposal inventory or bounded candidate text under current source authority.',
    inputSchema: ReadKnowledgeProposalRequestSchema,
    outputSchema: ReadKnowledgeProposalResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.proposal.decide': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Decide one fixed Knowledge Proposal through its review and publication owner.',
    inputSchema: SubmitKnowledgeProposalDecisionRequestSchema.extend({
      ...workspaceSelector,
      proposalId: z.string().min(1),
    }).strict(),
    outputSchema: SubmitKnowledgeProposalDecisionResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.proposal.reverse': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Reverse the unchanged page application of one accepted Knowledge Proposal.',
    inputSchema: ReverseKnowledgeProposalRequestSchema.extend({
      ...workspaceSelector,
      proposalId: z.string().min(1),
    }).strict(),
    outputSchema: ReverseKnowledgeProposalResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;

/** One public Notebook page lifecycle; all mutations use the existing publisher. */
export const KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS = {
  'knowledge.schema.apply': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Apply an exact human-reviewed complete Workspace schema report under its idle lifecycle freeze.',
    inputSchema: ApplyKnowledgeSchemaRequestSchema,
    outputSchema: ApplyKnowledgeSchemaResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace-schema' },
  },
  'knowledge.schema.preview': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Inspect a draft schema against admitted Workspace records and observed dependencies without activation.',
    inputSchema: PreviewKnowledgeSchemaRequestSchema,
    outputSchema: PreviewKnowledgeSchemaResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.history': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read currently authorized Workspace notebook history.',
    inputSchema: KnowledgeNotebookHistoryRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeNotebookHistoryResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.diff': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Compare exact published Workspace notebook revisions or preview a selected restore.',
    inputSchema: KnowledgeNotebookDiffRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: KnowledgeNotebookDiffResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.restore': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Restore selected historical pages through a new fixed-base Workspace publication.',
    inputSchema: RestoreKnowledgeNotebookRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: RestoreKnowledgeNotebookResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },

  'knowledge.notebook.update': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Publish one fixed-base Workspace notebook changeset.',
    inputSchema: UpdateKnowledgeNotebookRequestSchema.safeExtend({ ...workspaceSelector }).strict(),
    outputSchema: UpdateKnowledgeNotebookResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.list': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read an authorized fixed Notebook snapshot with complete OKF page bytes.',
    inputSchema: z
      .object({
        ...workspaceSelector,
        limit: z.number().int().positive().optional(),
        cursor: z.string().min(1).optional(),
      })
      .strict(),
    outputSchema: ListKnowledgeNotebookResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.create': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Create a new full OKF page through the fixed-base Notebook publisher.',
    inputSchema: CreateKnowledgeNotebookPageRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: UpdateKnowledgeNotebookResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.delete': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Remove exact human-confirmed page bytes while retaining Notebook history.',
    inputSchema: DeleteKnowledgeNotebookPageRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: UpdateKnowledgeNotebookResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.mask': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Mask one Workspace Knowledge page for administrators after confirming its references and quoted-text notice.',
    inputSchema: MaskNotebookPageRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: MaskWorkspaceNotebookPageResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.unmask': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Lift one or more active Workspace Knowledge masks without rewriting notebook history.',
    inputSchema: UnmaskNotebookPagesRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: UnmaskWorkspaceNotebookPagesResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'knowledge.notebook.masks': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'List active or lifted Workspace Knowledge masks for administrators without disclosing page text.',
    inputSchema: ListNotebookMasksRequestSchema.extend({ ...workspaceSelector }).strict(),
    outputSchema: ListWorkspaceNotebookMasksResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
