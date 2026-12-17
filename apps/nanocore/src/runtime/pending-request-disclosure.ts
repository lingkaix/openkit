import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';
import { canonicalJsonText } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import { prepareMemoryForgetEvidence, readMemoryForgetIntent } from '../knowledge/memory-forget.js';
import { readMemorySuppressions } from '../knowledge/memory-maintenance.js';
import type { FsStore } from '../lib/store.js';
import type { CoreDb } from '../storage/db.js';
import { userMemoryRoot } from '../storage/fs-layout.js';
import type { MemoryUser } from '../storage/user-memory-records.js';
import type { PendingRequestRecord } from './pending-requests.js';

/** Inclusive encoded presentation limits, independent of capture and delivery limits. */
export const APPROVAL_DETAIL_BYTES = 524_288;
export const APPROVAL_SUMMARY_BYTES = 2_048;

/** Bounds ordinary copy on UTF-8 boundaries and visibly labels it as a summary. */
export function approvalCardCopy(
  title: string,
  description: string
): { title: string; description: string } {
  return {
    title: shorten(title.startsWith('Summary: ') ? title : `Summary: ${title}`, 512),
    description: shorten(description, APPROVAL_SUMMARY_BYTES - 513),
  };
}

/** Only an authenticated self confirmation with retained Source references needs a User read. */
export function needsApprovalEvidence(record: PendingRequestRecord, actor: Actor): boolean {
  return (
    record.governedIntent?.operation === 'memory.forget' &&
    record.responsibleUserId === actor.userId &&
    Array.isArray(record.governedIntent.sourceFingerprints) &&
    record.governedIntent.sourceFingerprints.length > 0
  );
}

/** The caller reloads the pending record after this read and checks the exact effect synchronously. */
export function prepareApprovalEvidence(
  record: PendingRequestRecord,
  coreDb: CoreDb,
  actor: Actor
) {
  return needsApprovalEvidence(record, actor)
    ? prepareMemoryForgetEvidence(record, coreDb.dataRoot, actor)
    : null;
}

/** Projects the complete immutable effect for a currently authorized responsible user or administrator. No projection or read receipt is persisted. */
export function projectApprovalEffect(input: {
  record: PendingRequestRecord;
  memoryUser: MemoryUser | null;
  store: FsStore;
  coreDb?: CoreDb | undefined;
  actor?: Actor | undefined;
  sqlite?: import('better-sqlite3').Database | undefined;
  checkCommandIntent?:
    | ((
        sqlite: import('better-sqlite3').Database,
        record: PendingRequestRecord,
        actor: Actor,
        memoryUser: MemoryUser | null
      ) => void)
    | undefined;
}): ApprovalEffectPreview {
  const { record, store, actor, coreDb } = input;
  const administrator = Boolean(coreDb && actor && isCurrentDeploymentAdministrator(coreDb, actor));
  if (
    !actor ||
    (actor.userId !== record.responsibleUserId && !administrator) ||
    (coreDb &&
      !authorizeWorkspace(coreDb, actor, record.workspaceId, {
        policyOperation: 'thread.read',
        mutating: false,
      })) ||
    !isThreadIdVisible(store, record.workspaceId, record.threadId, actor.userId, administrator)
  )
    return { status: 'unavailable', reason: 'Current Thread access is unavailable.' };
  try {
    // Never use the shortened card to approve a publication. The exact retained
    // body owner must provide the current, digest-verified dispatch before approval.
    if (record.governedIntent?.operation === 'channel.publish')
      return {
        status: 'unavailable',
        reason: 'The exact Discord publication body is unavailable.',
      };
    if (record.governedIntent?.operation === 'mcp.definition.approve') {
      // Reuse the actual command service's current authority/catalog check; absence cannot approve.
      if (!input.sqlite || !input.checkCommandIntent)
        return { status: 'unavailable', reason: 'Current MCP review admission is unavailable.' };
      input.checkCommandIntent(input.sqlite, record, actor, null);
    }
    if (record.governedIntent?.operation === 'memory.forget') {
      // Retained confirmation evidence must not become a model-readable copy of forgotten Memory.
      const owner = record.governedIntent.ownerScope as
        | { kind?: unknown; userId?: unknown }
        | undefined;
      const pageId = record.governedIntent.pageId;
      if (
        !coreDb ||
        !isCanonicalUserActive(coreDb, record.responsibleUserId) ||
        owner?.kind !== 'user' ||
        owner.userId !== record.responsibleUserId ||
        typeof pageId !== 'string' ||
        readMemorySuppressions(
          userMemoryRoot(coreDb.dataRoot, record.responsibleUserId),
          record.responsibleUserId
        ).some((row) => row.payload.pageId === pageId)
      )
        return { status: 'unavailable', reason: 'The Memory target is unavailable.' };
      readMemoryForgetIntent(record, { coreDb, actor, memoryUser: input.memoryUser });
    }
    const intent = record.serverId
      ? JSON.parse(record.canonicalArgumentsJson!)
      : record.governedIntent;
    if (!intent || typeof intent !== 'object' || Array.isArray(intent))
      return { status: 'unavailable', reason: 'Complete captured effect could not be loaded.' };
    // Project only effect fields, never transport configuration, credentials or runtime context.
    const effect = record.serverId
      ? {
          serverId: record.serverId,
          toolName: record.toolName,
          argumentsDigest: record.argumentsDigest,
          arguments: intent,
        }
      : intent;
    const detail = canonicalJsonText(effect);
    if (Buffer.byteLength(detail, 'utf8') > APPROVAL_DETAIL_BYTES)
      return { status: 'unavailable', reason: 'Complete exact effect exceeds the detail limit.' };
    const copy = approvalCardCopy(
      record.title ?? 'Approval requested',
      record.description ?? 'Inspect the complete exact effect.'
    );
    return { status: 'available', summary: `${copy.title}\n${copy.description}`, detail };
  } catch (cause) {
    try {
      logRedactedErrorCause('replaced_error', cause);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    return { status: 'unavailable', reason: 'Complete captured effect could not be loaded.' };
  }
}

/** Fits display text by encoded bytes without splitting a Unicode scalar value. */
function shorten(value: string, bytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= bytes) return value;
  let result = '';
  for (const character of value) {
    if (Buffer.byteLength(`${result}${character}…`, 'utf8') > bytes) break;
    result += character;
  }
  return `${result}…`;
}
