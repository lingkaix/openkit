import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  approveMcpDefinitionInTx,
  canonicalMcpToolSchemas,
  type McpToolDefinitionAdmission,
  readMcpToolDefinitionAdmissionInTx,
  readRetainedMcpSchemaInTx,
} from '../capability/gateway-storage.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';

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
  /** What was accepted before, or null when nothing was. The person decides about this difference. */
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

/** What one Turn may use of a tool server at most. It is fixed in the write that starts the Turn. */
export interface ToolServerGrant {
  /** Whether Core had read definitions of this server before the Turn started. */
  readonly wasObserved: boolean;
  /** The digest of each supplied definition that was accepted then, by the name of its Tool. */
  readonly tools: Readonly<Record<string, string>>;
}
export type ToolGrants = Readonly<Record<string, ToolServerGrant>>;

type Tools = McpToolDefinitionAdmission['tools'];

/** Names one definition by its name, its description and its complete input schema. */
export const toolDefinitionDigest = (tool: Tools[number]) =>
  sha256CanonicalJson(canonicalMcpToolSchemas([tool]));

/** Reads what a Turn that starts in this transaction gets of the servers of its package. */
export const readToolGrants = (
  tx: StorageReadTx,
  workspaceId: string,
  servers: readonly { readonly id: string; readonly allowedTools: readonly string[] }[]
): ToolGrants =>
  Object.fromEntries(
    servers.map(({ id, allowedTools }) => {
      const latest = readMcpToolDefinitionAdmissionInTx(tx, workspaceId, id);
      const accepted = (latest?.approvedTools ?? []).filter(({ name }) =>
        allowedTools.includes(name)
      );
      return [
        id,
        {
          wasObserved: latest !== null,
          tools: Object.fromEntries(
            accepted.map((tool) => [tool.name, toolDefinitionDigest(tool)])
          ),
        },
      ];
    })
  );

/** The definitions that a server gave last, what is accepted now, and what was accepted first. */
export interface ServerToolDefinitions extends McpToolDefinitionAdmission {
  /** The first definitions of a server count as accepted. A review names what it replaced. */
  readonly firstTools: Tools | null;
}

export function readServerToolDefinitions(
  tx: StorageReadTx,
  workspaceId: string,
  serverId: string
): ServerToolDefinitions | null {
  const latest = readMcpToolDefinitionAdmissionInTx(tx, workspaceId, serverId);
  if (!latest) return null;
  const replaced = tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND resolution = 'granted' AND server_id IS NULL
       AND json_extract(governed_intent_json, '$.operation') = ?
       AND json_extract(governed_intent_json, '$.catalogEntryId') = ?
     ORDER BY rowid LIMIT 1`,
    workspaceId,
    DEFINITION_REVIEW,
    serverId
  );
  const review = replaced && definitionReviewOf(replaced);
  if (!review) return { ...latest, firstTools: latest.approvedTools };
  const { acceptedDigest } = review;
  const first =
    acceptedDigest === null
      ? null
      : readRetainedMcpSchemaInTx(
          tx,
          workspaceId,
          serverId,
          definitionSnapshotId(serverId, acceptedDigest)
        );
  return { ...latest, firstTools: first?.tools ?? null };
}

/** The id under which the definitions of a server are kept. */
export const definitionSnapshotId = (serverId: string, contentDigest: string) =>
  `mcpsnap_${serverId}_${contentDigest}`;

/** Accepts the definitions of a granted request, in the write that stores the decision. */
export function acceptReviewedDefinition(tx: StorageWriteTx, gate: StoredGateRow): void {
  const review = definitionReviewOf(gate);
  if (!review) return;
  const { catalogEntryId, schemaSnapshotId, schemaDigest, acceptedDigest } = review;
  approveMcpDefinitionInTx(tx, {
    workspaceId: gate.workspace_id,
    catalogEntryId,
    schemaSnapshotId,
    schemaDigest,
    replacedDigest: acceptedDigest,
  });
}
