import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';
import { canonicalJsonText } from '@openkit/protocol';
import { boundedJsonText } from './bounded-read-text.js';
import {
  type McpToolDefinitionAdmission,
  readMcpToolSchemaSnapshotOffMain,
} from './capability/gateway-storage.js';
import { readMemoryForgetShownPage } from './knowledge/user-memory-service.js';
import { OperationError } from './operation-error.js';
import type { GateRecord } from './runtime/gate.js';
import { readToolDefinitions } from './runtime/team-tools.js';
import { type DefinitionReview, readDefinitionReview } from './runtime/tool-definition-review.js';

const DETAIL_BYTES = 524_288;
const unavailable = (reason: string): ApprovalEffectPreview => ({ status: 'unavailable', reason });

/**
 * Operations whose request only refers to what an approval does. The captured intent alone would
 * mislead the person who decides, so such a request can only be denied.
 */
const ONLY_REFERS: Readonly<Record<string, string>> = {
  'channel.publish': 'The exact publication body is not available here.',
};

/** Refuses a grant whose complete effect cannot be shown. A denial needs no effect. */
export async function requireExactEffect(dataRoot: string, gate: GateRecord): Promise<void> {
  const effect = await approvalEffect(dataRoot, gate, gate.responsibleUserId);
  if (effect.status === 'unavailable')
    throw new OperationError('approval_preview_unavailable', effect.reason, 409);
}

type Tools = McpToolDefinitionAdmission['tools'];

/**
 * The definitions that a review is about. While it waits, only the changed Tools with what an
 * administrator accepted before; afterwards, all Tools that the request was about.
 */
async function reviewedTools(
  dataRoot: string,
  { workspaceId, state }: GateRecord,
  { catalogEntryId, schemaSnapshotId, acceptedDigest }: DefinitionReview
) {
  if (state !== 'pending') {
    const stored = (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
      kind: 'retained',
      workspaceId,
      catalogEntryId,
      schemaSnapshotId,
    })) as { readonly tools: Tools } | null;
    return stored && { tools: stored.tools };
  }
  const definitions = await readToolDefinitions(dataRoot, workspaceId, catalogEntryId);
  if (definitions?.schemaSnapshotId !== schemaSnapshotId) return null;
  const { tools, approvedTools, approvedSchemaDigest } = definitions;
  // Without the accepted definitions, a changed Tool would look like a new one.
  if (approvedSchemaDigest !== acceptedDigest || (acceptedDigest !== null && !approvedTools))
    return null;
  const named = (from: Tools | null, name: string) => from?.find((tool) => tool.name === name);
  const names = new Set([...(approvedTools ?? []), ...tools].map(({ name }) => name));
  const changes = [...names].sort().map((name) => ({
    accepted: named(approvedTools, name) ?? null,
    changed: named(tools, name) ?? null,
  }));
  return {
    changes: changes.filter(
      ({ accepted, changed }) => canonicalJsonText(accepted) !== canonicalJsonText(changed)
    ),
  };
}

/**
 * Shows a person the complete effect of one approval: the captured command or call, and no
 * configuration, credential or runtime context. A shortened effect is never shown as the whole.
 */
export async function approvalEffect(
  dataRoot: string,
  gate: GateRecord,
  viewerUserId: string | null = null
): Promise<ApprovalEffectPreview> {
  const { governedIntent, serverId, toolName, argumentsDigest, canonicalArgumentsJson } = gate;
  const operation = governedIntent?.operation;
  const elsewhere = typeof operation === 'string' ? ONLY_REFERS[operation] : undefined;
  if (elsewhere) return unavailable(elsewhere);
  const review = serverId ? null : readDefinitionReview(governedIntent);
  const reviewed = review && (await reviewedTools(dataRoot, gate, review));
  // Its digest alone would not tell the person what a changed Tool says to an Agent.
  if (review && !reviewed) return unavailable('The definitions of this request are not kept.');
  let shown: string | undefined;
  if (operation === 'memory.forget' && gate.state === 'pending') {
    const owner = governedIntent?.ownerScope;
    const userId =
      owner && typeof owner === 'object' && 'userId' in owner && typeof owner.userId === 'string'
        ? owner.userId
        : null;
    if (!userId || viewerUserId !== userId)
      return unavailable('Only the owner of this Memory page can see what will be removed.');
    const pageId = governedIntent?.pageId;
    const notebookRevision = governedIntent?.notebookRevision;
    const digest = governedIntent?.digest;
    if (
      typeof pageId !== 'string' ||
      typeof notebookRevision !== 'string' ||
      typeof digest !== 'string'
    )
      return unavailable('The exact Memory confirmation is unavailable.');
    const content = await readMemoryForgetShownPage(dataRoot, {
      ownerScope: { kind: 'user', userId },
      pageId,
      notebookRevision,
      digest,
    });
    if (content === null)
      return unavailable('The page to forget is no longer the one that was shown.');
    shown = content;
  }
  const effect = serverId
    ? canonicalArgumentsJson && {
        serverId,
        toolName,
        argumentsDigest,
        arguments: JSON.parse(canonicalArgumentsJson) as unknown,
      }
    : governedIntent && { ...governedIntent, ...reviewed, ...(shown ? { content: shown } : {}) };
  if (!effect) return unavailable('The request holds no complete effect.');
  const detail = canonicalJsonText(effect);
  if (Buffer.byteLength(detail) > DETAIL_BYTES)
    return unavailable('The complete effect exceeds the limit of this view.');
  const title = boundedJsonText(gate.title ?? 'Approval requested', 512);
  const description = boundedJsonText(gate.description ?? 'Inspect the complete effect.', 1024);
  return { status: 'available', summary: `${title}\n${description}`, detail };
}
