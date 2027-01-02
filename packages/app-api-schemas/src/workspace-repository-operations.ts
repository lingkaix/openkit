import {
  ExistingConfigReadSetSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema/config-identity';
import { WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { defineApiOperations } from './operation-contract.js';

/** Redacted saved and active state of the Workspace-owned repository. */
export const workspaceRepositoryConfiguredSchema = z
  .object({
    state: z.literal('configured'),
    url: z.string(),
    /** The saved branch. Without it, Core does not know one: none was given, or it was not saved. */
    branch: z.string().min(1).optional(),
    revision: ResourceDigestSchema,
    readSet: ExistingConfigReadSetSchema,
    active: z.boolean(),
  })
  .strict();

/** Read projection for callers with current Workspace configuration authority. */
export const workspaceRepositorySupplySchema = z.discriminatedUnion('state', [
  workspaceRepositoryConfiguredSchema,
  z
    .object({
      state: z.literal('empty'),
      revision: ResourceDigestSchema,
      readSet: ExistingConfigReadSetSchema,
    })
    .strict(),
  z.object({ state: z.literal('unavailable') }).strict(),
]);

/** Person-initiated Workspace configuration, addressed separately from deployment administration. */
export const WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS = defineApiOperations({
  'workspace.repository-supply': {
    stability: 'release-coupled',
    description: 'Attach or refresh one public Git repository for new Workspace Worker runs.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        expectedReadSet: ExistingConfigReadSetSchema,
        url: z.string().trim().min(1).max(280),
        branch: z.string().trim().min(1).max(255).optional(),
      })
      .strict(),
    outputSchema: workspaceRepositoryConfiguredSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'workspace' },
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
});
