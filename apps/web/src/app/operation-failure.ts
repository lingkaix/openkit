import { projectOperationFailure } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { notSentMessage } from '../screens/account/account-visit';
import type { Operation } from './sent-change';

/** A client fallback can carry a code too. Only a parsed Core answer can settle a write. */
export function operationFailure(error: unknown, assistantSubmit = false) {
  const local = notSentMessage(error);
  if (local) return { kind: 'refused', reason: local } as const;
  if (!(error instanceof ApiCallError) || error.coreMessage === undefined)
    return { kind: 'unknown' } as const;
  const result = projectOperationFailure({
    status: error.status,
    code: error.code,
    coreMessage: error.coreMessage,
    assistantSubmit,
  });
  if (result.kind === 'refused' && !result.reason) {
    if (error.code === 'config_revision_conflict')
      return { ...result, reason: 'The configuration changed. Load it again.' };
    if (error.code === 'revision_conflict')
      return { ...result, reason: 'This record changed. Check the latest version.' };
  }
  return result;
}

/** Both fallbacks belong to the page, never to an exception or provider. */
export function operationFailureMessage(error: unknown, refused: string, unknown: string): string {
  const result = operationFailure(error);
  return result.kind === 'refused' ? (result.reason ?? refused) : unknown;
}

export function savedError(op: Operation, status?: number, code?: string) {
  if (op === 'channel.pair-close' && status === 503 && code === 'channel_text_removal_unknown')
    return 'The pair is closed. Some of its message text may still be stored.';
  if (
    status === 409 &&
    [
      'catalog.mcp-create',
      'catalog.mcp-remove',
      'catalog.mcp-select',
      'catalog.mcp-binding',
    ].includes(op) &&
    (code === 'mcp_config_saved_activation_failed' ||
      code === 'mcp_config_saved_activation_unknown')
  )
    return 'The MCP configuration was saved. Check runtime status before making another change. This version may not be active.';
}
export function ambiguous(op: Operation, status?: number, code?: string) {
  return (
    status === 409 &&
    ((op === 'vault.provider-api-key-set' && code === 'provider_api_key_recovery_required') ||
      (op === 'workspace.archive' && code === 'workspace_lifecycle_conflict') ||
      (op.startsWith('vault.') && code === 'vault_recovery_required'))
  );
}
