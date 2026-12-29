import {
  ArchiveThreadRequestSchema,
  CreateThreadRequestSchema,
  ItemIdSchema,
  ItemSchema,
  ListThreadItemsResponseSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UpdateThreadRequestSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import {
  CascadeAffectedSummarySchema,
  CascadePreviewRequestSchema,
  CascadePreviewResponseSchema,
} from './cascade.js';
import { ThreadDashboardResponseSchema } from './dashboard.js';
import type { OperationDefinition } from './operation-contract.js';
import { ProductThreadSchema } from './thread-projection.js';
import { ThreadTimelineInputSchema, ThreadTimelineResponseSchema } from './thread-timeline.js';
import { WorkerEnvironmentStorageRefSchema } from './worker-environment.js';

/** Credentials already used by the public Workspace, Thread and Turn families. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

const workspaceSelector = { workspaceId: WorkspaceIdSchema };

const threadSelector = { ...workspaceSelector, threadId: ThreadIdSchema };

/** Most UTF-8 bytes of one message that records finished work. */
export const THREAD_MESSAGE_MAX_BYTES = 65_536;

/** The exact text of one message. Text that UTF-8 cannot hold is refused, so nothing is replaced. */
const ThreadMessageTextSchema = z
  .string()
  .min(1)
  .refine(
    (text) => {
      const bytes = new TextEncoder().encode(text);
      return (
        bytes.byteLength <= THREAD_MESSAGE_MAX_BYTES &&
        new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === text
      );
    },
    { message: 'A message must be valid text of at most 65,536 UTF-8 bytes.' }
  );

/** Public list view excludes retained segmentation reservations from Thread items. */
export const ProductListThreadsResponseSchema = z.object({
  items: z.array(ProductThreadSchema),
  nextCursor: z.string().min(1).nullable().optional(),
});

/** Explicit choice accepted as-is by Task start to continue in a Thread's earlier directory. */
export const ThreadEarlierDirectoryChoiceSchema = z
  .object({
    kind: z.literal('selected'),
    storageRef: WorkerEnvironmentStorageRefSchema,
    expectedRevision: z.number().int().positive(),
    purpose: z.literal('work'),
    reuseWorkSlotRef: z.string().regex(/^wsl_[a-f0-9]{32}$/),
  })
  .strict();

/** Why the earlier directory of a restored Thread cannot be used by the next Task. */
export const ThreadEarlierDirectoryUnavailableReasonSchema = z.enum([
  'secret_unavailable',
  'git_after_backup',
  'other_user_work',
  'storage_unavailable',
]);

/** Derived offer for the next Task of a restored Thread to continue in its earlier directory. */
export const ThreadEarlierDirectorySchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      choice: ThreadEarlierDirectoryChoiceSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      reason: ThreadEarlierDirectoryUnavailableReasonSchema,
      message: z.string().min(1),
    })
    .strict(),
]);

export type ThreadEarlierDirectory = z.infer<typeof ThreadEarlierDirectorySchema>;

/** Read view of one visible Thread, including its optional post-restore earlier-directory offer. */
export const ThreadReadResponseSchema = ProductThreadSchema.safeExtend({
  earlierDirectory: ThreadEarlierDirectorySchema.optional(),
});

/** Current User membership for the required bounded selection; never a complete Thread read. */
export const ThreadReadStateResponseSchema = z.object({
  scope: z.literal('window'),
  readItemIds: z.array(ItemIdSchema).max(200),
  unreadItemIds: z.array(ItemIdSchema).max(200),
});

/** FULL-acknowledged selected identities or a bulk selection count; never the retained union. */
export const ThreadMarkReadResponseSchema = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal('window'),
    acknowledgedItemIds: z.array(ItemIdSchema).max(200),
  }),
  z.object({ scope: z.literal('thread'), acknowledgedCount: z.number().int().nonnegative() }),
]);

/** Thread commands and audience-scoped reads retain the protocol, closeout and dashboard owners. */
export const THREAD_OPERATION_DEFINITIONS = {
  'thread.list': {
    remoteMcp: 'native',
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List visible Threads in one Workspace.',
    inputSchema: z.object(workspaceSelector).strict(),
    outputSchema: ProductListThreadsResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.update': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Update one visible Thread with exact command replay.',
    inputSchema: UpdateThreadRequestSchema.strict(),
    outputSchema: ProductThreadSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'thread.archive': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Archive one visible Thread and close out its pending requests.',
    inputSchema: ArchiveThreadRequestSchema,
    outputSchema: ProductThreadSchema.safeExtend({
      affected: CascadeAffectedSummarySchema.optional(),
    }),
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'work.cascade-preview': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Preview every caller-visible object affected by a cascading stop, cancel, archive, or delete.',
    inputSchema: CascadePreviewRequestSchema,
    outputSchema: CascadePreviewResponseSchema,
    credentials: [...publicCredentials, 'coordinator', 'worker-package'] as const,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'thread.create': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Create one Thread; private by default, explicitly workspace-shared for formal work.',
    inputSchema: CreateThreadRequestSchema.strict(),
    outputSchema: ProductThreadSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'thread.message-append': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description:
      'Record one message about finished work in an idle Thread. It starts no Agent and expects no answer.',
    inputSchema: z.strictObject({
      ...threadSelector,
      requestId: RequestIdSchema,
      text: ThreadMessageTextSchema,
    }),
    outputSchema: z.strictObject({
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      itemId: ItemIdSchema,
    }),
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'thread.read': {
    remoteMcp: 'native',
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read one visible Thread. After a Workspace restore, earlierDirectory offers the Thread directory from before the restore for the next Task only; pass its choice unchanged as workerStorageChoice to task.start (task_start) to continue there, or omit it to start in a new directory.',
    inputSchema: z.object(threadSelector).strict(),
    outputSchema: ThreadReadResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.timeline': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read bounded admission-ordered run entries or anchored Item windows for one visible Thread.',
    inputSchema: ThreadTimelineInputSchema,
    outputSchema: ThreadTimelineResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.item-body': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read one original Item body after exact Workspace, Thread, Turn and source admission.',
    inputSchema: z
      .object({ ...threadSelector, turnId: TurnIdSchema, itemId: ItemIdSchema })
      .strict(),
    outputSchema: z.object({ ...threadSelector, turnId: TurnIdSchema, item: ItemSchema }),
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.items': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List durable Items for one visible Thread.',
    inputSchema: z
      .object({
        ...threadSelector,
        since: z.number().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
        // Positional continuation only; addressed-Thread read authority stays with invocation.
        // Reject final line terminators that JavaScript's $ anchor permits.
        cursor: z
          .string()
          .regex(/^(0|[1-9]\d*)(?![\s\S])/)
          .refine((cursor) => Number.isSafeInteger(Number(cursor)))
          .optional(),
      })
      .strict(),
    outputSchema: ListThreadItemsResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.read-state': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read current User membership for 1 to 200 selected Items without marking read. A nonempty itemIds selection is required.',
    inputSchema: z
      .object({ ...threadSelector, itemIds: z.array(ItemIdSchema).min(1).max(200) })
      .strict(),
    outputSchema: ThreadReadStateResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'thread.mark-read': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Record displayed completed message Item IDs and return only their bounded acknowledgement. Omit itemIds only for explicit bulk Mark read, which acknowledges a count.',
    inputSchema: z
      .object({
        ...threadSelector,
        itemIds: z.array(ItemIdSchema).max(200).optional(),
      })
      .strict(),
    outputSchema: ThreadMarkReadResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: true,
  },
  'thread.dashboard': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one visible Thread dashboard.',
    inputSchema: z.object(threadSelector).strict(),
    outputSchema: ThreadDashboardResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
} as const satisfies Record<string, OperationDefinition>;
