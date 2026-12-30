import {
  ExistingConfigReadSetSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema/config-identity';
import { WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

/** Redacted saved and active state of the Workspace-owned repository. */
export const workspaceRepositoryConfiguredSchema = z
  .object({
    state: z.literal('configured'),
    url: z.string(),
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
export const WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS = {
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.configure',
    mutating: true,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
} as const satisfies Record<string, OperationDefinition>;
