import { projectOperationFailure } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { notSentMessage } from '../screens/account/account-visit';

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
