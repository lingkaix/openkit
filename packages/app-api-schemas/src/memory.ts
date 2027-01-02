import {
  KnowledgeNotebookRevisionSchema,
  KnowledgeSourceIdSchema,
  KnowledgeUserOwnerScopeSchema,
  RequestIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import type { ApiOperationId } from '@openkit/protocol/operations';
import {
  KnowledgeManagerDraftedProposalSchema,
  KnowledgePageObjectIdSchema,
  KnowledgeProposalReviewSchema,
  KnowledgeRetrievalResponseSchema,
  KnowledgeSourceSchema,
  RegisterKnowledgeSourceRequestSchema,
  RetrieveKnowledgeRequestSchema,
  validKnowledgeProposalShape,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  KnowledgeProposalApplicationSchema,
  SubmitKnowledgeProposalDecisionRequestSchema,
} from './action-center.js';
import { CascadeConfirmationDigestSchema } from './cascade.js';
import {
  KnowledgeAskRequestSchema,
  KnowledgeAskResponseSchema,
  KnowledgeMaintainRequestSchema,
  KnowledgeMaintenanceResponseSchema,
  KnowledgeTellRequestSchema,
} from './knowledge-agent.js';

import {
  KnowledgeNotebookPageIdSchema,
  KnowledgeNotebookPathSchema,
  UpdateKnowledgeNotebookRequestSchema,
} from './knowledge-notebook.js';
import {
  KnowledgeNotebookDiffRequestSchema,
  KnowledgeNotebookDiffResponseSchema,
  KnowledgeNotebookHistoryRequestSchema,
  KnowledgeNotebookHistoryResponseSchema,
  RestoreKnowledgeNotebookRequestSchema,
} from './knowledge-notebook-history.js';
import {
  ReadKnowledgeProposalRequestSchema,
  ReadKnowledgeProposalResponseSchema,
} from './knowledge-proposal-preview.js';
import { defineApiOperations, type OperationStability } from './operation-contract.js';

/** User ownership is resolved by current authentication, never selected by a Memory request. */
export const MemoryOwnerSchema = KnowledgeUserOwnerScopeSchema;
/** Same fixed-base Proposal and append-only Review families at the authenticated User owner. */
const { workspaceId: _proposalWorkspace, ...proposalShape } =
  KnowledgeManagerDraftedProposalSchema.shape;
const { workspaceId: _reviewWorkspace, ...reviewShape } = KnowledgeProposalReviewSchema.shape;
export const MemoryNotebookProposalSchema = z
  .object({ ...proposalShape, ownerScope: MemoryOwnerSchema })
  .strict()
  .refine(validKnowledgeProposalShape, 'Expected exactly one complete candidate shape.');
export const MemoryNotebookReviewSchema = z
  .object({ ...reviewShape, ownerScope: MemoryOwnerSchema })
  .strict()
  .refine(
    (value) => (value.knowledgePageId !== undefined) !== (value.changedPageIds !== undefined),
    'Expected exactly one complete candidate identity.'
  );
/** Review applies only the exact displayed candidate and retains the original Agent producer. */
export const MemoryProposalDecisionResponseSchema = z
  .object({
    proposalId: z.string().min(1),
    status: z.enum(['accepted', 'rejected', 'deferred']),
    review: MemoryNotebookReviewSchema,
    application: KnowledgeProposalApplicationSchema.nullable(),
  })
  .strict();

const PageIdSchema = KnowledgeNotebookPageIdSchema;
const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const PageFactsSchema = z.object({
  id: PageIdSchema,
  path: KnowledgeNotebookPathSchema,
  title: z.string().nullable(),
  sensitivity: z.enum(['public', 'normal', 'internal', 'confidential']),
  digest: DigestSchema,
});

/** Exact existing User notebook publication and scoped receipt, shared by explicit editing and restoration. */
export const MemoryPublicationSchema = z
  .object({
    outcome: z.literal('published'),
    ownerScope: MemoryOwnerSchema,
    baseRevision: KnowledgeNotebookRevisionSchema.nullable(),
    notebookRevision: KnowledgeNotebookRevisionSchema,
    changedPageIds: z.array(PageIdSchema).max(256),
    receiptRef: z
      .object({
        operation: z.enum([
          'knowledge.notebook.create',
          'knowledge.notebook.update',
          'knowledge.notebook.restore',
          'knowledge.notebook.delete',
          'memory.forget',
        ]),
        requestId: RequestIdSchema,
        ownerScope: MemoryOwnerSchema,
      })
      .strict(),
  })
  .strict();

/** Exact personally authored OKF bytes at one immutable published base. */
export const ChangeMemoryPageRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    pageId: PageIdSchema,
    content: z.string().refine((text) => new TextEncoder().encode(text).length <= 2 * 1024 * 1024),
    summary: UpdateKnowledgeNotebookRequestSchema.shape.summary,
  })
  .strict();

/** Null base is an explicit first save into a new User scope, never a missing-store recovery request. */
export const CreateMemoryPageRequestSchema = ChangeMemoryPageRequestSchema.extend({
  baseRevision: ChangeMemoryPageRequestSchema.shape.baseRevision.nullable(),
});

/** Direct signed-in person forget; omits `confirmationDigest` on the first preview call. */
export const ForgetMemoryPageRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    pageId: KnowledgePageObjectIdSchema,
    baseRevision: KnowledgeNotebookRevisionSchema,
    confirmationDigest: CascadeConfirmationDigestSchema.optional(),
  })
  .strict();

/** User-owned literal Source metadata uses the existing Source projection without a Workspace owner. */
export const UserMemorySourceSchema = KnowledgeSourceSchema.omit({ workspaceId: true }).extend({
  ownerScope: MemoryOwnerSchema,
  kind: z.literal('document'),
});

/** Explicit literal document intake grants no conversation, URL or file provenance. */
export const RegisterUserMemorySourceRequestSchema = RegisterKnowledgeSourceRequestSchema.pick({
  requestId: true,
  kind: true,
  title: true,
  content: true,
}).extend({ requestId: RequestIdSchema, kind: z.literal('document') });

/** One separately budgeted self Memory query; NanoCore derives its private Timeline and User owner. */
export const SearchMemoryRequestSchema = RetrieveKnowledgeRequestSchema.omit({
  sourceScope: true,
}).extend({ workspaceId: WorkspaceIdSchema });

/** Access class of a personal Memory operation that a User client may call. */
export type MemoryClientOperationClass = 'read' | 'create';

/** Single home for personal Memory client operation names and their read/create class. */
export const MEMORY_CLIENT_OPERATIONS = {
  'memory.source.list': 'read',
  'memory.source.read': 'read',
  'memory.list': 'read',
  'memory.read': 'read',
  'memory.create': 'create',
} as const satisfies Record<string, MemoryClientOperationClass>;

/** Client operation names that a User bearer may use on their own Memory. */
export type MemoryClientOperationId = keyof typeof MEMORY_CLIENT_OPERATIONS;

/** Returns the personal Memory client class of an operation, or undefined for non-client operations. */
export function memoryClientOperationClass(
  id: string | null | undefined
): MemoryClientOperationClass | undefined {
  return id && Object.hasOwn(MEMORY_CLIENT_OPERATIONS, id)
    ? MEMORY_CLIENT_OPERATIONS[id as MemoryClientOperationId]
    : undefined;
}

const selfCredentials = ['local-user', 'user-session', 'deployment-administrator'] as const;
const clientCredentials = [...selfCredentials, 'user-bearer'] as const;
const selfProjection = {
  target: { kind: 'user' },
  returnsOneTimeSecret: false,
  successStatus: 200,
} as const;

type MemoryOperationSpec = {
  readonly stability: OperationStability;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly outputSchema: z.ZodType;
};

type MemoryOperationImplementation<Id extends string, Spec extends MemoryOperationSpec> = Spec &
  typeof selfProjection & {
    readonly credentials: Id extends MemoryClientOperationId
      ? typeof clientCredentials
      : typeof selfCredentials;
  };

function defineMemoryOperations<
  const T extends Record<string, MemoryOperationSpec> &
    Record<MemoryClientOperationId, MemoryOperationSpec>,
>(specs: T & Record<Exclude<keyof T, ApiOperationId>, never>) {
  // Only the User's own page creation and page/Source reads have a client projection, derived from MEMORY_CLIENT_OPERATIONS.
  const implementations = Object.fromEntries(
    Object.entries<MemoryOperationSpec>(specs).map(([id, spec]) => [
      id,
      {
        ...spec,
        ...selfProjection,
        credentials: memoryClientOperationClass(id) ? clientCredentials : selfCredentials,
      },
    ])
  ) as { readonly [Id in keyof T & string]: MemoryOperationImplementation<Id, T[Id]> } & Record<
    Exclude<keyof T & string, ApiOperationId>,
    never
  >;
  return defineApiOperations(implementations);
}

/** Explicit self Memory and literal Source management; no Worker, automatic capture or caller-selected owner is admitted. */
export const MEMORY_OPERATION_DEFINITIONS = defineMemoryOperations({
  'memory.ask': {
    stability: 'release-coupled',
    description: 'Ask the current User Memory Knowledge Manager from a private Assistant Timeline.',
    inputSchema: KnowledgeAskRequestSchema,
    outputSchema: KnowledgeAskResponseSchema,
  },
  'memory.tell': {
    stability: 'release-coupled',
    description: 'Send explicit personal information to one bounded User Memory maintenance run.',
    inputSchema: KnowledgeTellRequestSchema,
    outputSchema: KnowledgeMaintenanceResponseSchema,
  },
  'memory.maintain': {
    stability: 'release-coupled',
    description:
      'Request bounded maintenance of current self Memory without learning from other Workspaces.',
    inputSchema: KnowledgeMaintainRequestSchema,
    outputSchema: KnowledgeMaintenanceResponseSchema,
  },
  'memory.proposal.read': {
    stability: 'release-coupled',
    description:
      'Inspect the exact current self Memory candidate and its bounded diff before Review.',
    inputSchema: z
      .object({
        proposalId: ReadKnowledgeProposalRequestSchema.shape.proposalId,
        path: ReadKnowledgeProposalRequestSchema.shape.path,
        offset: ReadKnowledgeProposalRequestSchema.shape.offset,
      })
      .strict()
      .refine(
        ({ path, offset }) => path !== undefined || offset === 0,
        'An offset requires a path.'
      ),
    outputSchema: ReadKnowledgeProposalResponseSchema,
  },
  'memory.proposal.decide': {
    stability: 'release-coupled',
    description: 'Record the current User decision on an exact fixed-base Memory candidate.',
    inputSchema: SubmitKnowledgeProposalDecisionRequestSchema.extend({
      proposalId: z.string().min(1),
    }),
    outputSchema: MemoryProposalDecisionResponseSchema,
  },
  'memory.search': {
    stability: 'settled',
    description:
      'Search current self Memory with a separate budget in the existing private Timeline.',
    inputSchema: SearchMemoryRequestSchema,
    outputSchema: KnowledgeRetrievalResponseSchema,
  },
  'memory.source.register': {
    stability: 'settled',
    description: 'Capture one exact literal document in the authenticated User Source scope.',
    inputSchema: RegisterUserMemorySourceRequestSchema,
    outputSchema: z.object({ source: UserMemorySourceSchema }),
  },
  'memory.source.list': {
    stability: 'settled',
    description: 'List explicit User Source metadata under current self authority.',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({ items: z.array(UserMemorySourceSchema) }),
  },
  'memory.source.read': {
    stability: 'settled',
    description: 'Read the exact captured bytes of one currently authorized User Source.',
    inputSchema: z.object({ sourceId: KnowledgeSourceIdSchema }).strict(),
    outputSchema: z.object({
      source: UserMemorySourceSchema.extend({ content: z.string() }).nullable(),
    }),
  },
  'memory.list': {
    stability: 'release-coupled',
    description: 'List current admitted Memory without disclosing suppressed entries.',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      notebookRevision: KnowledgeNotebookRevisionSchema,
      pages: z.array(PageFactsSchema),
    }),
  },
  'memory.read': {
    stability: 'release-coupled',
    description: 'Read one current admitted Memory page.',
    inputSchema: z.object({ pageId: PageIdSchema }).strict(),
    outputSchema: z.object({
      page: PageFactsSchema.extend({
        notebookRevision: KnowledgeNotebookRevisionSchema,
        content: z.string(),
      }).nullable(),
    }),
  },
  'memory.create': {
    stability: 'release-coupled',
    description: 'Save exact personally authored Memory under a new page identity.',
    inputSchema: CreateMemoryPageRequestSchema,
    outputSchema: MemoryPublicationSchema,
  },
  'memory.update': {
    stability: 'release-coupled',
    description: 'Edit exact personally authored Memory at its current notebook base.',
    inputSchema: ChangeMemoryPageRequestSchema,
    outputSchema: MemoryPublicationSchema,
  },
  'memory.notebook.history': {
    stability: 'release-coupled',
    description: 'Inspect currently authorized Memory history with forgotten details unavailable.',
    inputSchema: KnowledgeNotebookHistoryRequestSchema,
    outputSchema: KnowledgeNotebookHistoryResponseSchema,
  },
  'memory.notebook.diff': {
    stability: 'release-coupled',
    description: 'Compare admitted Memory revisions without exposing suppressed content.',
    inputSchema: KnowledgeNotebookDiffRequestSchema,
    outputSchema: KnowledgeNotebookDiffResponseSchema,
  },
  'memory.notebook.restore': {
    stability: 'release-coupled',
    description:
      'Restore admitted Memory content as a new fixed-base revision without deleting pages.',
    inputSchema: RestoreKnowledgeNotebookRequestSchema.omit({ confirmRemoval: true }),
    outputSchema: MemoryPublicationSchema,
  },
  'memory.forget': {
    stability: 'release-coupled',
    description:
      'Permanently forget one personal Memory page for its signed-in person after confirming its references and quoted-text notice.',
    inputSchema: ForgetMemoryPageRequestSchema,
    outputSchema: MemoryPublicationSchema,
  },
});
