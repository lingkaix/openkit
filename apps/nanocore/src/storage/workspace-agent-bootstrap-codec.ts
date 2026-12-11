import { ThreadIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const record = z.record(z.string(), z.unknown());

/** A private import's exact product baseline and explicit stopped chat scopes. */
export const WorkspaceAgentBootstrapSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    generation: z.literal(1),
    importRequestKey: z.string().min(1).max(1024),
    timestamp: z.string().datetime(),
    root: z.string().min(1),
    fileIdentity: z.string().regex(/^\d+:\d+$/),
    workspace: record,
    threads: z.array(record),
    sessions: z.array(record),
    turns: z.array(record),
    scopes: z
      .array(
        z
          .object({
            threadId: ThreadIdSchema,
            scopeKind: z.literal('chat'),
            scopeRef: ThreadIdSchema,
          })
          .strict()
      )
      .min(1),
    entries: z.array(
      z
        .object({
          input: z
            .object({
              kind: z.enum(['item', 'event']),
              turnId: z.string(),
              sequence: z.number().int().positive(),
              expectedRevision: z.number().int().nonnegative(),
              content: record,
            })
            .strict(),
          id: z.string(),
          identity: z.string(),
          readMetadata: z.string(),
        })
        .strict()
    ),
  })
  .strict();

export type WorkspaceAgentBootstrap = z.infer<typeof WorkspaceAgentBootstrapSchema>;

/** Only the same-filesystem private staging location may use the permit. */
export function isWorkspaceAgentBootstrapRoot(dataRoot: string, input: WorkspaceAgentBootstrap) {
  const prefix = `${dataRoot}/workspaces/.staging/${input.workspaceId}-`;
  return input.root.startsWith(prefix) && /^[0-9a-f-]{36}$/.test(input.root.slice(prefix.length));
}
