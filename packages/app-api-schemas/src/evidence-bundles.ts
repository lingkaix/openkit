import { WorkspaceIdSchema } from '@openkit/protocol';
import { EvidenceBundleRecordSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

/** Read-only workspace evidence bundle list response. */
export const ListWorkspaceEvidenceBundlesResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    evidenceBundles: z.array(EvidenceBundleRecordSchema),
  })
  .strict();

/** Read-only workspace evidence bundle list response. */
export type ListWorkspaceEvidenceBundlesResponse = z.infer<
  typeof ListWorkspaceEvidenceBundlesResponseSchema
>;
