import { z } from 'zod';
import { approveMcpDefinitionInTx } from '../capability/gateway-storage.js';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';

/*
 * The review of a tool server whose definitions changed.
 *
 * A changed Tool stays away from every Worker until a deployment administrator accepts exactly the
 * definitions that Core read. The request names them by their digest. Accepting them permits no use of
 * a Tool: Policy decides about that as before.
 */

export const DEFINITION_REVIEW = 'mcp.definition.approve';

const definitionReview = z.strictObject({
  operation: z.literal(DEFINITION_REVIEW),
  catalogEntryId: z.string().min(1),
  catalogDigest: z.string().min(1),
  schemaSnapshotId: z.string().min(1),
  schemaDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type DefinitionReview = z.output<typeof definitionReview>;

/** Reads what a stored command asks for, or answers null when it is about something else. */
export const readDefinitionReview = (
  intent: Readonly<Record<string, unknown>> | null
): DefinitionReview | null =>
  intent?.operation === DEFINITION_REVIEW ? definitionReview.parse(intent) : null;

/** What a request asks to accept, or null when it is about something else. */
export const definitionReviewOf = (
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'governed_intent_json'>
): DefinitionReview | null =>
  gate.kind === 'approval' && gate.server_id === null && gate.governed_intent_json !== null
    ? readDefinitionReview(JSON.parse(gate.governed_intent_json))
    : null;

/** Accepts the definitions of a granted request, in the write that stores the decision. */
export function acceptReviewedDefinition(tx: StorageWriteTx, gate: StoredGateRow): void {
  const review = definitionReviewOf(gate);
  if (!review) return;
  const { catalogEntryId, schemaSnapshotId, schemaDigest } = review;
  approveMcpDefinitionInTx(tx, {
    workspaceId: gate.workspace_id,
    catalogEntryId,
    schemaSnapshotId,
    schemaDigest,
  });
}
