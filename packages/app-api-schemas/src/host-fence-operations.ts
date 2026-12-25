import { ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

/** How many entries of one kind an answer names. The count beside a list covers all of them. */
export const HOST_FENCE_LIST_LIMIT = 100;

const HostIdSchema = z.string().min(1).max(256);
const CountSchema = z.number().int().nonnegative();

/** Entries with the number of all of them, because an answer names only some. */
const listOf = <Entry extends z.ZodType>(entry: Entry) =>
  z.object({ count: CountSchema, items: z.array(entry).max(HOST_FENCE_LIST_LIMIT) }).strict();

const TurnOnHostSchema = z
  .object({ workspaceId: WorkspaceIdSchema, threadId: ThreadIdSchema, turnId: TurnIdSchema })
  .strict();

/** What the decision ends. Identities, states, and counts only. */
export const HostFenceEndsSchema = z
  .object({
    /** Turns that have not ended. A Turn whose Workspace Core cannot read counts as one of them. */
    turns: listOf(TurnOnHostSchema),
    sandboxes: listOf(
      z
        .object({
          sandboxId: z.string().min(1),
          /** The Turns of the Workers whose files Core does not have. They are lost. */
          filesNotCollected: z.array(TurnOnHostSchema),
        })
        .strict()
    ),
    /** Storages of Threads. A Thread cannot continue its conversation without its storage. */
    threadStorages: listOf(
      z
        .object({
          storageRef: z.string().min(1),
          workspaceId: WorkspaceIdSchema,
          threadIds: z.array(ThreadIdSchema),
          /**
           * Earlier Workers whose files are only in this storage. Null when Core cannot read the
           * Workspace, so that nobody knows.
           */
          workersWithUncollectedFiles: CountSchema.nullable(),
        })
        .strict()
    ),
    /**
     * Storages whose removal was asked for and is not proved. It can never be proved after the decision,
     * so their data may stay on the disk of that machine.
     */
    storagesInRemoval: listOf(
      z.object({ storageRef: z.string().min(1), workspaceId: WorkspaceIdSchema }).strict()
    ),
    transportTokens: CountSchema,
  })
  .strict();

const FencedHostSchema = z
  .object({
    hostId: HostIdSchema,
    state: z.literal('fenced'),
    fencedAt: z.string().datetime(),
    auditEventId: z.string().min(1),
    ended: z
      .object({
        turns: CountSchema,
        sandboxes: CountSchema,
        threadStorages: CountSchema,
        storagesInRemoval: CountSchema,
        transportTokens: CountSchema,
      })
      .strict(),
  })
  .strict();

/** The decision that a NanoHost never comes back, and what it ends. */
export const HOST_FENCE_OPERATION_DEFINITIONS = {
  'nanohost.fence-read': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Read what nanohost.fence would end for one NanoHost, and whether it is possible now. It changes nothing.',
    inputSchema: z.object({ hostId: HostIdSchema }).strict(),
    outputSchema: z
      .object({
        hostId: HostIdSchema,
        state: z.enum(['online', 'unreachable', 'fenced']),
        /** Whether the configuration names this Host. */
        isConfigured: z.boolean(),
        /** The last time that Core heard from this Host, as far as Core knows. */
        lastContactAt: z.string().datetime().nullable(),
        /** Something to consider first, for example that another step can bring the Host back. */
        notice: z.string().nullable(),
        /** Why the decision is not possible now. Null when it is. */
        refusal: z
          .object({ code: z.string().min(1), message: z.string().min(1) })
          .strict()
          .nullable(),
        /** Covers everything in this answer. The decision repeats it. */
        expectedRevision: z.number().int().positive().safe(),
        ends: HostFenceEndsSchema,
      })
      .strict(),
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'deployment' },
    policyOperation: 'api.call',
    mutating: false,
  },
  'nanohost.fence': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Fence a NanoHost whose machine is gone for good. Its Sandboxes, its storages, and the files that Core does not have are lost, and their places are free. Nobody can take this back. Only a signed-in administrator can send it; an access Token is refused. Read nanohost.fence-read first.',
    inputSchema: z
      .object({
        hostId: HostIdSchema,
        expectedRevision: z.number().int().positive().safe(),
        /** The word of the administrator. Core cannot check it. */
        machineCannotRunAgain: z.literal(true),
      })
      .strict(),
    outputSchema: FencedHostSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'deployment' },
    policyOperation: 'api.call',
    mutating: true,
  },
} as const satisfies Record<string, OperationDefinition>;
