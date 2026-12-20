import { WorkspaceIdSchema } from '@openkit/protocol';
import { RuntimeEvidenceRecordSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

/** Read-only workspace runtime evidence list response. */
export const ListWorkspaceRuntimeEvidenceResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    runtimeEvidence: z.array(RuntimeEvidenceRecordSchema),
  })
  .strict();

/** Read-only workspace runtime evidence list response. */
export type ListWorkspaceRuntimeEvidenceResponse = z.infer<
  typeof ListWorkspaceRuntimeEvidenceResponseSchema
>;
