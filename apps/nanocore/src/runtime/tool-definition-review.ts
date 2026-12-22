import { z } from 'zod';
import {
  approveMcpDefinitionInTx,
  type McpToolDefinitionAdmission,
  readMcpToolDefinitionAdmissionInTx,
  readRetainedMcpSchemaInTx,
} from '../capability/gateway-storage.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';

/*
 * The review of a tool server whose definitions changed.
 *
 * A changed Tool stays away from every Worker until a deployment administrator accepts exactly the
 * definitions that Core read. The request names them by their digest. Accepting them permits no use of
 * a Tool: Policy decides about that as before.
 */

export const DEFINITION_REVIEW = 'mcp.definition.approve';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const definitionReview = z.strictObject({
  operation: z.literal(DEFINITION_REVIEW),
  catalogEntryId: z.string().min(1),
  catalogDigest: z.string().min(1),
  schemaSnapshotId: z.string().min(1),
  schemaDigest: digest,
  /** What an administrator accepted before, or null. A Turn that runs keeps to it. */
  acceptedDigest: digest.nullable(),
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

/** The definitions that a server gave last, and what was accepted, now and when a Turn started. */
export interface TurnToolDefinitions extends McpToolDefinitionAdmission {
  readonly acceptedAtStart: McpToolDefinitionAdmission['tools'] | null;
}

/**
 * Reads the definitions of a server for one Turn. The first grant after the Turn started names what
 * was accepted until then.
 */
export function readTurnToolDefinitions(
  tx: StorageReadTx,
  workspaceId: string,
  serverId: string,
  startedAt: string
): TurnToolDefinitions | null {
  const latest = readMcpToolDefinitionAdmissionInTx(tx, workspaceId, serverId);
  if (!latest) return null;
  const replaced = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE workspace_id = ? AND decided_at >= ? AND resolution = 'granted' AND server_id IS NULL
         AND json_extract(governed_intent_json, '$.operation') = ?
       ORDER BY decided_at, request_id`,
      workspaceId,
      startedAt,
      DEFINITION_REVIEW
    )
    .map(definitionReviewOf)
    .find((review) => review?.catalogEntryId === serverId);
  if (!replaced) return { ...latest, acceptedAtStart: latest.approvedTools };
  const { acceptedDigest } = replaced;
  return {
    ...latest,
    acceptedAtStart:
      acceptedDigest === null
        ? null
        : (readRetainedMcpSchemaInTx(
            tx,
            workspaceId,
            serverId,
            definitionSnapshotId(serverId, acceptedDigest)
          )?.tools ?? null),
  };
}

/** The id under which the definitions of a server are kept. */
export const definitionSnapshotId = (serverId: string, contentDigest: string) =>
  `mcpsnap_${serverId}_${contentDigest}`;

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
