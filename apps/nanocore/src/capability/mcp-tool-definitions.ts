import { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  readMcpToolDefinitionAdmissionInTx,
  writeMcpSnapshotAdmissionInTx,
} from './gateway-storage.js';

export {
  canonicalMcpToolSchemas,
  type McpToolDefinitionAdmission,
  readLiveMcpSchemaByDigestInTx,
  readMcpToolDefinitionAdmissionInTx,
  readMcpToolSchemaSnapshotOffMain,
  recordMcpToolSchemaSnapshotOffMain,
} from './gateway-storage.js';

const McpSchemaApproveInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    catalogEntryId: z.string().min(1),
    schemaSnapshotId: z.string().min(1),
    schemaDigest: z.string().regex(/^[a-f0-9]{64}$/),
    /** What was accepted when the person was asked. The decision is about exactly this change. */
    replacedDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict();

/** Approves the current observed MCP definition candidate inside a Workspace write transaction. */
export function approveMcpDefinitionInTx(
  tx: StorageWriteTx,
  input: z.infer<typeof McpSchemaApproveInputSchema>
): string {
  const admission = readMcpToolDefinitionAdmissionInTx(tx, input.workspaceId, input.catalogEntryId);
  if (
    !admission ||
    admission.schemaSnapshotId !== input.schemaSnapshotId ||
    admission.contentDigest !== input.schemaDigest ||
    admission.approvedSchemaDigest !== input.replacedDigest ||
    admission.approvedSchemaDigest === admission.contentDigest
  ) {
    throw new StorageOperationRefusalError('approval_preview_unavailable', {
      owner: 'Gateway',
      check: 'mcp-definition-candidate',
      stage: 'execute',
    });
  }
  writeMcpSnapshotAdmissionInTx(tx, {
    workspaceId: input.workspaceId,
    catalogEntryId: input.catalogEntryId,
    schemaSnapshotId: admission.schemaSnapshotId,
    capturedAt: admission.capturedAt,
    serverVersion: admission.serverVersion,
    approvedSchemaDigest: admission.contentDigest,
  });
  return admission.schemaSnapshotId;
}
