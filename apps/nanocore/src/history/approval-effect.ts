import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';
import { canonicalJsonText } from '@openkit/protocol';
import { boundedJsonText } from '../bounded-read-text.js';
import {
  type McpToolDefinitionAdmission,
  readMcpToolSchemaSnapshotOffMain,
} from '../capability/gateway-storage.js';
import { previewActionApproval } from '../generative-kernel/action-calls.js';
import { OperationError } from '../operation-error.js';
import { readToolDefinitions } from '../runtime/team-tools.js';
import { type DefinitionReview, readDefinitionReview } from '../runtime/tool-definition-review.js';
import type { GateRecord } from './gate.js';

const DETAIL_BYTES = 524_288;
const unavailable = (reason: string): ApprovalEffectPreview => ({ status: 'unavailable', reason });

/** Refuses a grant whose complete effect cannot be shown. A denial needs no effect. */
export async function requireExactEffect(dataRoot: string, gate: GateRecord): Promise<void> {
  const effect = await approvalEffect(dataRoot, gate);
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
  gate: GateRecord
): Promise<ApprovalEffectPreview> {
  const { governedIntent, serverId, toolName, argumentsDigest, canonicalArgumentsJson } = gate;
  const review = serverId ? null : readDefinitionReview(governedIntent);
  const reviewed = review && (await reviewedTools(dataRoot, gate, review));
  // Its digest alone would not tell the person what a changed Tool says to an Agent.
  if (review && !reviewed) return unavailable('The definitions of this request are not kept.');
  const action =
    serverId === 'openkit-actions' ||
    (serverId === 'openkit-generative' &&
      (toolName === 'action_call' || toolName === 'action_read'));
  const preview = action ? await previewActionApproval(dataRoot, gate).catch(() => null) : null;
  const effect = action
    ? preview?.detail
    : serverId
      ? canonicalArgumentsJson && {
          serverId,
          toolName,
          argumentsDigest,
          arguments: JSON.parse(canonicalArgumentsJson) as unknown,
        }
      : governedIntent && { ...governedIntent, ...reviewed };
  if (!effect) return unavailable('The request holds no complete effect.');
  const detail = canonicalJsonText(effect);
  const connector = preview && 'action' in preview ? preview.action : undefined;
  if (
    Buffer.byteLength(detail) + (connector ? Buffer.byteLength(canonicalJsonText(connector)) : 0) >
    DETAIL_BYTES
  )
    return unavailable('The complete effect exceeds the limit of this view.');
  const title = boundedJsonText(gate.title ?? 'Approval requested', 512);
  const description = boundedJsonText(gate.description ?? 'Inspect the complete effect.', 1024);
  return {
    status: 'available',
    summary: `${title}\n${description}`,
    detail,
    ...(connector ? { action: connector } : {}),
  };
}
