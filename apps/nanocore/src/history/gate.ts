import {
  AnswerUserInputRequestSchema,
  ApprovalRequestSchema,
  type AssistantHandoff,
  deriveEntityId,
  type Item,
  LifecycleGateError,
  type PendingRequestOutcome,
  PendingRequestOutcomeSchema,
  UserInputQuestionsSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { InboxAuthorityReadSchema, readInboxAuthorityInTx } from '../auth/identity-storage.js';
import { applyGoalDecision, goalDecisionEffects, goalIntentOf } from '../goals/goal-decisions.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { acceptReviewedDefinition, definitionReviewOf } from '../runtime/tool-definition-review.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  compareWithEarlier,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  DECIDABLE_TURN_STATES,
  type StoredGateRow,
  type StoredTurnRow,
} from '../storage/lifecycle-bindings-history.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import {
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import { endingFields } from './gate-outcomes.js';
import {
  endPendingGate,
  type GateItemStep,
  gateItemId,
  gateNeedsRunningTurn,
  gateOutlivesFailedTurn,
  matchesPendingQuestion,
  pendingGatesOfEndedTurns,
  SELECT_GATE_COLUMNS,
  selectGateRow,
  writeGateAuditInTx,
} from './gate-records.js';
import type { HistoryReader, HistoryWriter } from './history-events.js';
import { putItem } from './history-items.js';
import { readThreadAudienceInTx } from './history-operations.js';
import { decodeStoredTurnRow } from './history-records.js';
import { endTurn, endTurnEffects, isEndedTurn } from './history-turns.js';
import { openHistoryReaderInTx, readItemInTx } from './history-tx.js';
import { PendingRequestCommandError } from './pending-request-error.js';
import type { TurnState } from './retained-work-metadata-v1.js';

type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** Default Gate TTL (24 hours) clamped against any bound parent Turn deadline. */
const DEFAULT_GATE_TTL_MS = 24 * 60 * 60 * 1000;

/** Default queue continuation deadline assigned by T5 (15 minutes), clamped to Turn deadline. */
const DEFAULT_QUEUE_DEADLINE_MS = 15 * 60 * 1000;

/** Default expiry sweep interval for active deployment polling (30 seconds). */
const DEFAULT_EXPIRY_SWEEP_INTERVAL_MS = 30_000;

/**
 * Verified deciding authority facts supplied from live admission/Policy evaluation on Main
 * (never from untrusted caller JSON) and re-checked inside the deciding SQLite transaction.
 */
export interface GateActorAuthority {
  readonly isDeploymentAdministrator: boolean;
  readonly policyPermits: boolean;
  readonly policyVersionId: string;
}

/**
 * The sign-in or token with which a person decided, without any secret.
 *
 * The owner of the approved effect checks it again before the effect, because it can be revoked
 * after the decision.
 */
export type DecidingCredential = Pick<
  Actor,
  'kind' | 'sessionId' | 'tokenId' | 'tokenScope' | 'tokenWorkspaceIds' | 'adminTokenId'
>;

/** Authenticated caller authority required by every History Gate read operation (A2). */
export interface GateReadCaller {
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  /** Loaded Thread reader visibility for this caller, never stored. */
  readonly reader?: StorageCaller | undefined;
}

interface GateReadGrant {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly isDeploymentAdministrator: boolean;
  readonly reader?: StorageCaller | undefined;
}

interface GateWriteGrant {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly isDeploymentAdministrator: boolean;
  readonly allowSensitive: boolean;
}

/** Persisted Gate (`pending_requests`) record projected from the Workspace SQLite database. */
export interface GateRecord {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly kind: 'approval' | 'user-input';
  readonly requesterKind: StoredGateRow['requester_kind'];
  readonly agentId: string | null;
  readonly launchId: string | null;
  readonly responsibleUserId: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly resolution: 'granted' | 'denied' | 'answered' | null;
  readonly decidingActorKind: 'user' | 'system' | null;
  readonly decidingActorId: string | null;
  readonly decidingActorContext: Readonly<Record<string, unknown>> | null;
  readonly decidedAt: string | null;
  readonly answerMap: Readonly<Record<string, unknown>> | null;
  readonly ending: 'withdrawn' | 'invalidated' | null;
  readonly invalidatingEvent: string | null;
  readonly endingActorKind: 'user' | 'system' | null;
  readonly endingActorId: string | null;
  readonly endedAt: string | null;
  readonly serverId: string | null;
  readonly catalogRevision: string | null;
  readonly schemaSnapshotId: string | null;
  readonly toolName: string | null;
  readonly canonicalArgumentsJson: string | null;
  readonly argumentsDigest: string | null;
  readonly packageDigest: string | null;
  readonly policyDecisionId: string | null;
  readonly approvalKind: 'permission' | 'destructive-action' | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly questions: readonly unknown[] | null;
  readonly governedIntent: Readonly<Record<string, unknown>> | null;
  readonly expiresAt: string | null;
  readonly claim: StoredGateRow['claim'];
  readonly executionCallId: string | null;
  readonly disposition: StoredGateRow['disposition'];
  readonly dispositionReason: string | null;
  readonly delivery: StoredGateRow['delivery'];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Alias preserving the domain record name used by pending-request operations. */
export type PendingRequestRecord = GateRecord;

/** Minimal Gate lineage & independent version evidence read off-Main before mutation. */
export interface GateLineage {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly kind: 'approval' | 'user-input';
  readonly responsibleUserId: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly updatedAt: string;
  readonly expiresAt: string | null;
  readonly parentTurnStatus: string | null;
  readonly parentTurnRevision: number | null;
}

/** Minimal due-expiry entry returned by `gate.list-due` for the expiry sweep caller (G-A4). */
export interface DueGateExpiryEntry {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly parentTurnRevision: number;
}

interface GetGateInput {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly caller: GateReadCaller;
}

interface GateSettlementInput extends GetGateInput {
  readonly operation: 'approval.respond' | 'question.answer';
  readonly threadId: string;
  readonly turnId: string;
  readonly commandId: string;
}

interface ListGatesInput {
  readonly workspaceId: string;
  readonly threadIds?: readonly string[] | undefined;
  /** Leaves out requests that already have an outcome. */
  readonly state?: 'pending' | undefined;
  readonly caller: GateReadCaller;
}

interface GateLineageInput {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly caller: GateReadCaller;
}

interface ListDueGatesInput {
  readonly workspaceId: string;
  readonly now?: string | undefined;
  readonly limit?: number | undefined;
}

/** Captured external/MCP tool-call binding for an agent-raised approval Gate (G-A2). */
export interface CapturedGateCallInput {
  readonly serverId: string;
  readonly catalogRevision?: string | null | undefined;
  readonly schemaSnapshotId?: string | null | undefined;
  readonly toolName: string;
  readonly canonicalArgumentsJson: string;
  readonly argumentsDigest: string;
  readonly packageDigest?: string | null | undefined;
  readonly policyDecisionId?: string | null | undefined;
}

export interface CreateGateInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly kind: 'approval' | 'user-input';
  readonly requesterKind: GateRecord['requesterKind'];
  readonly responsibleUserId: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly blocking?: boolean | undefined;
  readonly expiresAt?: string | undefined;
  readonly policyVersionId?: string | undefined;
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly call?: CapturedGateCallInput | undefined;
  readonly approval?:
    | {
        readonly kind: 'permission' | 'destructive-action';
        readonly title: string;
        readonly description: string;
      }
    | undefined;
  /** Why the questions are asked. Without it, lists show the first question. */
  readonly prompt?: string | undefined;
  readonly questions?: readonly unknown[] | undefined;
  /** The exact work that the Assistant asks a person to confirm. */
  readonly assistantHandoff?: AssistantHandoff | undefined;
  /** The directory for a request Item that is too large for its row. */
  readonly contentRoot?: string | undefined;
  readonly governedIntent?: Readonly<Record<string, unknown>> | undefined;
  readonly now?: string | undefined;
}

export interface RespondGateInput {
  /** Current Thread visibility of the person deciding, never part of the retained decision. */
  readonly reader?: StorageCaller;
  readonly approvalRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly decision: 'granted' | 'denied';
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  readonly decidingCredential?: DecidingCredential | undefined;
  readonly requestId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

export interface AnswerGateInput {
  /** Current Thread visibility of the person answering, never part of the retained decision. */
  readonly reader?: StorageCaller | undefined;
  readonly userInputRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly answers: Readonly<Record<string, readonly [string]>>;
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  readonly decidingCredential?: DecidingCredential | undefined;
  readonly requestId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

export interface WithdrawGateInput {
  /** Current Thread visibility of the person withdrawing, never part of the retained decision. */
  readonly reader?: StorageCaller | undefined;
  readonly pendingRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  readonly requestId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

export interface ExpireGateInput {
  readonly pendingRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

interface RawThreadRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly status: 'active' | 'archived';
  readonly revision: number;
  readonly record_json: string;
}

const GATE_RECORD_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'requestId',
  'workspaceId',
  'threadId',
  'raisingTurnId',
  'requestItemId',
  'kind',
  'requesterKind',
  'agentId',
  'launchId',
  'responsibleUserId',
  'state',
  'resolution',
  'decidingActorKind',
  'decidingActorId',
  'decidingActorContext',
  'decidedAt',
  'answerMap',
  'ending',
  'invalidatingEvent',
  'endingActorKind',
  'endingActorId',
  'endedAt',
  'serverId',
  'catalogRevision',
  'schemaSnapshotId',
  'toolName',
  'canonicalArgumentsJson',
  'argumentsDigest',
  'packageDigest',
  'policyDecisionId',
  'approvalKind',
  'title',
  'description',
  'questions',
  'governedIntent',
  'expiresAt',
  'claim',
  'executionCallId',
  'disposition',
  'dispositionReason',
  'delivery',
  'createdAt',
  'updatedAt',
]);

/** Identifies a command-intent approval independently of requester (A-PRT-58/59/73, G-A2). */
export function isCommandIntentApproval(
  record: Pick<GateRecord, 'kind' | 'serverId' | 'governedIntent'>
): boolean {
  return record.kind === 'approval' && record.serverId === null && record.governedIntent !== null;
}

/** Deterministic capability execution call ID bound to a captured agent-call approval (G-A2). */
export function executionCallIdForGate(requestId: string): string {
  return deriveEntityId('cap', ['pending', requestId]);
}

function assertNonEmptyString(value: unknown, _label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'input-string',
      stage: 'validate',
    });
  }
  return value;
}

function assertList(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check: 'input-list',
    stage: 'validate',
  });
}

function assertObjectRecord(value: unknown, _label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'input-object',
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertActorAuthority(value: unknown): GateActorAuthority {
  const obj = assertObjectRecord(value, 'actorAuthority');
  if (
    typeof obj.isDeploymentAdministrator !== 'boolean' ||
    typeof obj.policyPermits !== 'boolean' ||
    typeof obj.policyVersionId !== 'string'
  ) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'actor-authority',
      stage: 'validate',
    });
  }
  return value as GateActorAuthority;
}

function assertReadCaller(value: unknown): GateReadCaller {
  const obj = assertObjectRecord(value, 'caller');
  return {
    actorId: assertNonEmptyString(obj.actorId, 'caller.actorId'),
    actorAuthority: assertActorAuthority(obj.actorAuthority),
    ...(obj.reader === undefined ? {} : { reader: parseStorageCaller(obj.reader) }),
  };
}

/** Names each stored field, so that nothing else of the caller is kept. */
function decidingActorContext(input: RespondGateInput | AnswerGateInput): string {
  const { kind, sessionId, tokenId, tokenScope, tokenWorkspaceIds, adminTokenId } =
    input.decidingCredential ?? {};
  return JSON.stringify({
    ...input.actorAuthority,
    userId: input.actorId,
    kind,
    sessionId,
    tokenId,
    tokenScope,
    tokenWorkspaceIds,
    adminTokenId,
  });
}

function validateCapturedCallTuple(
  serverId: string | null,
  toolName: string | null,
  canonicalArgumentsJson: string | null,
  argumentsDigest: string | null
): void {
  if (serverId === null) return;
  if (
    serverId.trim().length === 0 ||
    !toolName ||
    toolName.trim().length === 0 ||
    !canonicalArgumentsJson ||
    !argumentsDigest ||
    argumentsDigest.trim().length === 0
  ) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'captured-call-binding',
      stage: 'validate',
    });
  }
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(canonicalArgumentsJson);
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'invalid_request',
      {
        owner: 'History',
        check: 'captured-call-json',
        stage: 'validate',
      },
      { cause }
    );
  }
  const computedDigest = sha256CanonicalJson(parsedArgs);
  const normalizedExpected = argumentsDigest.startsWith('sha256:')
    ? argumentsDigest.slice('sha256:'.length)
    : argumentsDigest;
  if (normalizedExpected !== computedDigest) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'captured-call-digest',
      stage: 'validate',
    });
  }
}

function validateGateRecordOutput(
  value: unknown,
  grant?: GateReadGrant | GateWriteGrant
): GateRecord {
  const obj = assertObjectRecord(value, 'gateRecord');
  for (const key of Object.keys(obj)) {
    if (!GATE_RECORD_ALLOWED_KEYS.has(key)) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'History',
        check: 'output-keys',
        stage: 'project',
      });
    }
  }
  assertNonEmptyString(obj.requestId, 'requestId');
  assertNonEmptyString(obj.workspaceId, 'workspaceId');
  assertNonEmptyString(obj.threadId, 'threadId');
  assertNonEmptyString(obj.raisingTurnId, 'raisingTurnId');
  assertNonEmptyString(obj.requestItemId, 'requestItemId');
  assertNonEmptyString(obj.responsibleUserId, 'responsibleUserId');
  if (obj.kind !== 'approval' && obj.kind !== 'user-input') {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'output-kind',
      stage: 'project',
    });
  }
  if (obj.state !== 'pending' && obj.state !== 'resolved' && obj.state !== 'ended') {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'output-state',
      stage: 'project',
    });
  }
  const record = value as GateRecord;
  if (grant) {
    if (record.workspaceId !== grant.workspaceId) {
      throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
        owner: 'History',
        check: 'output-workspace',
        stage: 'project',
      });
    }
    const canSeeSensitive =
      ('allowSensitive' in grant && grant.allowSensitive) ||
      grant.isDeploymentAdministrator ||
      record.responsibleUserId === grant.actorId;
    if (
      !canSeeSensitive &&
      (record.answerMap !== null ||
        record.governedIntent !== null ||
        record.canonicalArgumentsJson !== null ||
        record.decidingActorContext !== null)
    ) {
      throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
        owner: 'History',
        check: 'output-redaction',
        stage: 'project',
      });
    }
  }
  return record;
}

function isThreadVisibleToCaller(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: {
    readonly actorId: string;
    readonly isDeploymentAdministrator?: boolean | undefined;
    readonly reader?: StorageCaller | undefined;
  }
): boolean {
  const thread = tx.get<{ readonly record_json: string }>(
    `SELECT record_json FROM control_threads WHERE id = ? AND workspace_id = ?`,
    threadId,
    workspaceId
  );
  if (!thread) return false;
  try {
    const parsed = JSON.parse(thread.record_json) as Record<string, unknown>;
    if (parsed.visibility === 'private') {
      if (
        typeof parsed.privateOwnerUserId !== 'string' ||
        parsed.privateOwnerUserId !== caller.actorId
      ) {
        return false;
      }
    }
    if (caller.reader !== undefined) {
      if (caller.reader.kind !== 'user' || caller.reader.userId !== caller.actorId) {
        return false;
      }
      return mayReadThreadRecord(
        {
          id: threadId,
          owner: { kind: 'workspace', workspaceId },
          parentThreadId: typeof parsed.parentThreadId === 'string' ? parsed.parentThreadId : null,
          visibility: parsed.visibility,
          privateOwnerUserId: parsed.privateOwnerUserId,
        },
        {
          ...caller.reader,
          isDeploymentAdministrator:
            caller.reader.isDeploymentAdministrator && caller.isDeploymentAdministrator === true,
        }
      );
    }
    return true;
  } catch {
    return false;
  }
}

/** A missing or unreadable Item cannot authorize a fresh decision. Keep the record inspectable. */
function pendingQuestion(reader: HistoryReader, row: StoredGateRow) {
  try {
    const item = readItemInTx(reader, row.request_item_id);
    return matchesPendingQuestion(row, item) ? item : null;
  } catch {
    return null;
  }
}

/** Both answering and withdrawing consume the same pending question. */
function requirePendingQuestion(ctx: StorageReadContext, row: StoredGateRow) {
  const reader = openHistoryReaderInTx(ctx, {
    owner: { kind: 'workspace', workspaceId: row.workspace_id },
  });
  const item = pendingQuestion(reader, row);
  if (!item) throw new StorageOperationRefusalError('recovery_required');
  return item;
}

/** Keep the stored state, but withhold contradictory questions from decision surfaces. */
export function gateForDisplay(reader: HistoryReader, row: StoredGateRow): GateRecord {
  if (row.kind === 'user-input' && row.state === 'pending' && !pendingQuestion(reader, row))
    return rowToGateRecord({ ...row, questions_json: null, answer_map_json: null });
  return rowToGateRecord(row);
}

function projectGateRecordForCaller(full: GateRecord, grant: GateReadGrant): GateRecord {
  const canSeeSensitive =
    grant.isDeploymentAdministrator || full.responsibleUserId === grant.actorId;
  if (canSeeSensitive) return full;
  return {
    ...full,
    answerMap: null,
    governedIntent: null,
    canonicalArgumentsJson: null,
    decidingActorContext: null,
  };
}

function parseAuthorizationContext(raw: string | null): {
  readonly expiresAt: string | null;
  readonly policyVersionId: string | null;
  readonly responsibleMembershipRevision: number | null;
} {
  if (!raw) {
    return { expiresAt: null, policyVersionId: null, responsibleMembershipRevision: null };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const memRev =
      typeof parsed.responsibleMembershipRevision === 'number' &&
      Number.isSafeInteger(parsed.responsibleMembershipRevision) &&
      parsed.responsibleMembershipRevision > 0
        ? parsed.responsibleMembershipRevision
        : null;
    return {
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
      policyVersionId:
        typeof parsed.policyVersionId === 'string' && parsed.policyVersionId.trim().length > 0
          ? parsed.policyVersionId
          : null,
      responsibleMembershipRevision: memRev,
    };
  } catch {
    return { expiresAt: null, policyVersionId: null, responsibleMembershipRevision: null };
  }
}

export function rowToGateRecord(row: StoredGateRow): GateRecord {
  const authContext = parseAuthorizationContext(row.authorization_context_json);
  return {
    requestId: row.request_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    raisingTurnId: row.raising_turn_id,
    requestItemId: row.request_item_id,
    kind: row.kind,
    requesterKind: row.requester_kind,
    agentId: row.agent_id,
    launchId: row.launch_id,
    responsibleUserId: row.responsible_user_id,
    state: row.state,
    resolution: row.resolution,
    decidingActorKind: row.deciding_actor_kind,
    decidingActorId: row.deciding_actor_id,
    decidingActorContext: row.deciding_actor_context_json
      ? (JSON.parse(row.deciding_actor_context_json) as Readonly<Record<string, unknown>>)
      : null,
    decidedAt: row.decided_at,
    answerMap: row.answer_map_json
      ? (JSON.parse(row.answer_map_json) as Readonly<Record<string, unknown>>)
      : null,
    ending: row.ending,
    invalidatingEvent: row.invalidating_event,
    endingActorKind: row.ending_actor_kind,
    endingActorId: row.ending_actor_id,
    endedAt: row.ended_at,
    serverId: row.server_id,
    catalogRevision: row.catalog_revision,
    schemaSnapshotId: row.schema_snapshot_id,
    toolName: row.tool_name,
    canonicalArgumentsJson: row.canonical_arguments_json,
    argumentsDigest: row.arguments_digest,
    packageDigest: row.package_digest,
    policyDecisionId: row.policy_decision_id,
    approvalKind: row.approval_kind,
    title: row.title,
    description: row.description,
    questions: row.questions_json ? (JSON.parse(row.questions_json) as readonly unknown[]) : null,
    governedIntent: row.governed_intent_json
      ? (JSON.parse(row.governed_intent_json) as Readonly<Record<string, unknown>>)
      : null,
    expiresAt: authContext.expiresAt,
    claim: row.claim,
    executionCallId: row.execution_call_id,
    disposition: row.disposition,
    dispositionReason: row.disposition_reason,
    delivery: row.delivery,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertSelectedGeneration(
  actualGeneration: number | undefined,
  expectedGeneration: number
): void {
  if (
    actualGeneration === undefined ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 1 ||
    actualGeneration !== expectedGeneration
  ) {
    throw new StorageOperationRefusalError('pending_request_conflict', {
      owner: 'History',
      check: 'generation',
      stage: 'execute',
    });
  }
}

/** Whether a pending Gate can still be decided under the state of its raising Turn (`A-POL-106`). */
function isTurnDecidableForGate(turnStatus: string, gate: StoredGateRow): boolean {
  if (gateOutlivesFailedTurn(gate)) return true;
  return (
    DECIDABLE_TURN_STATES.has(turnStatus) &&
    !(turnStatus === 'Completed' && gateNeedsRunningTurn(gate))
  );
}

function loadLiveParentTurn(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): { readonly thread: RawThreadRow; readonly turn: StoredTurnRow } {
  const thread = tx.get<RawThreadRow>(
    `SELECT id, workspace_id, status, revision, record_json
     FROM control_threads
     WHERE id = ? AND workspace_id = ?`,
    threadId,
    workspaceId
  );
  if (!thread || thread.status !== 'active') {
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 'parent-thread',
      stage: 'execute',
    });
  }
  const turn = tx.get<StoredTurnRow>(
    `SELECT id, thread_id, status, schema_version, revision, record_json,
            admission_order, thread_read_order
     FROM control_turns
     WHERE id = ? AND thread_id = ?`,
    turnId,
    threadId
  );
  if (!turn) {
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 'parent-turn',
      stage: 'execute',
    });
  }
  return { thread, turn };
}

function isOwningWaitingGateOnTurn(turn: StoredTurnRow, gateRequestId: string): boolean {
  if (turn.status !== 'Waiting') return false;
  return decodeStoredTurnRow(turn).record.waitingGateId === gateRequestId;
}

function hasOpenItemOnTurn(tx: StorageReadTx, turnId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM control_product_entries
       WHERE kind = 'item' AND turn_id = ? AND is_current = 1
         AND json_extract(content_json, '$.status') IN ('in_progress', 'open', 'streaming')
       LIMIT 1`,
      turnId
    ) !== undefined
  );
}

/** Verifies the linked request Item still exists and is current in the raising Turn (A-PRT-71, G-A6). */
function assertLinkedRequestItemPresent(tx: StorageReadTx, row: StoredGateRow): void {
  const present =
    tx.get(
      `SELECT 1 FROM control_product_entries
       WHERE kind = 'item' AND id = ? AND turn_id = ? AND is_current = 1
       LIMIT 1`,
      row.request_item_id,
      row.raising_turn_id
    ) !== undefined;
  if (!present) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'request-item-present',
      stage: 'execute',
    });
  }
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim().length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function resolveClampedExpiresAt(
  nowIso: string,
  requestedExpiresAt: string | undefined,
  turn: StoredTurnRow
): string {
  const nowMs = parseIsoMs(nowIso);
  if (nowMs === null) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'timestamp',
      stage: 'execute',
    });
  }
  let targetMs =
    requestedExpiresAt !== undefined ? parseIsoMs(requestedExpiresAt) : nowMs + DEFAULT_GATE_TTL_MS;
  if (targetMs === null || targetMs <= nowMs) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'expires-at',
      stage: 'execute',
    });
  }
  const turnRecord = decodeStoredTurnRow(turn).record;
  const turnDeadlineMs =
    typeof turnRecord.deadlineAt === 'string' ? parseIsoMs(turnRecord.deadlineAt) : null;
  if (turnDeadlineMs !== null) {
    if (turnDeadlineMs <= nowMs) {
      throw new StorageOperationRefusalError('pending_request_expired', {
        owner: 'History',
        check: 'turn-deadline',
        stage: 'execute',
      });
    }
    targetMs = Math.min(targetMs, turnDeadlineMs);
  }
  return new Date(targetMs).toISOString();
}

function assertGateNotExpired(row: StoredGateRow, nowIso: string): void {
  const nowMs = parseIsoMs(nowIso);
  const expiresAtMs = parseIsoMs(
    parseAuthorizationContext(row.authorization_context_json).expiresAt
  );
  if (nowMs === null || expiresAtMs === null || nowMs >= expiresAtMs) {
    throw new StorageOperationRefusalError('pending_request_expired', {
      owner: 'History',
      check: 'gate-expiry',
      stage: 'execute',
    });
  }
}

/** Reads active Workspace membership revision inside the deciding transaction. */
function readActiveWorkspaceMemberRevision(
  tx: StorageReadTx,
  workspaceId: string,
  actorId: string
): number | null {
  const hasTable =
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_members'`) !==
    undefined;
  if (!hasTable) return null;
  const row = tx.get<{ readonly revision: number }>(
    `SELECT revision FROM workspace_members
     WHERE workspace_id = ? AND user_id = ? AND status = 'active'
     LIMIT 1`,
    workspaceId,
    actorId
  );
  return row ? row.revision : null;
}

function hasLiveWorkspaceMemberAuthority(
  tx: StorageReadTx,
  workspaceId: string,
  actorId: string
): boolean {
  return readActiveWorkspaceMemberRevision(tx, workspaceId, actorId) !== null;
}

/** Whether the responsible person is still the member that they were when the request was raised. */
export function isResponsibleUserCurrent(tx: StorageReadTx, row: StoredGateRow): boolean {
  const { responsibleMembershipRevision } = parseAuthorizationContext(
    row.authorization_context_json
  );
  const current = readActiveWorkspaceMemberRevision(tx, row.workspace_id, row.responsible_user_id);
  return (
    current !== null &&
    (responsibleMembershipRevision === null || current === responsibleMembershipRevision)
  );
}

/**
 * Enforces real deciding authority inside the SQLite transaction (A-PRT-54/61, A-POL-65/104/105, G-A1, RG-TA-4):
 * - Policy must currently permit `approval.respond` (with a valid non-empty `policyVersionId`), AND
 * - For pending proposal decisions (`requirePendingValidity: true`), even an administrator CANNOT
 *   resurrect an invalidated proposal:
 *     (1) the responsible user must STILL hold active Workspace membership at the exact continuous
 *         `responsibleMembershipRevision` recorded when the proposal was raised (prevents
 *         remove-then-rejoin resurrection), AND
 *     (2) if the proposal bound a `policyVersionId`, the live `authority.policyVersionId` must match it.
 * - Deciding actor must be EITHER the responsible active member OR a verified deployment administrator.
 */
function authorizeGateDecider(
  tx: StorageReadTx,
  row: StoredGateRow,
  actorId: string,
  authority: GateActorAuthority | undefined,
  options: { readonly requirePendingValidity: boolean }
): boolean {
  if (
    !authority ||
    authority.policyPermits !== true ||
    typeof authority.policyVersionId !== 'string' ||
    authority.policyVersionId.trim().length === 0
  ) {
    return false;
  }
  if (options.requirePendingValidity && row.state === 'pending') {
    const authCtx = parseAuthorizationContext(row.authorization_context_json);
    if (authCtx.policyVersionId !== null && authority.policyVersionId !== authCtx.policyVersionId) {
      return false;
    }
    if (!isResponsibleUserCurrent(tx, row)) return false;
  }
  if (actorId === row.responsible_user_id) {
    return hasLiveWorkspaceMemberAuthority(tx, row.workspace_id, actorId);
  }
  return authority.isDeploymentAdministrator === true;
}

function authorizeWorkspaceReadCaller(
  ctx: StorageReadContext,
  workspaceId: string,
  caller: GateReadCaller
): StorageAuthorityDecision<GateReadGrant> {
  if (
    caller.actorAuthority.policyPermits !== true ||
    caller.actorAuthority.policyVersionId.trim().length === 0
  ) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  if (
    caller.reader !== undefined &&
    (caller.reader.kind !== 'user' || caller.reader.userId !== caller.actorId)
  ) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  const permitted =
    caller.actorAuthority.isDeploymentAdministrator ||
    hasLiveWorkspaceMemberAuthority(ctx.tx, workspaceId, caller.actorId);
  if (!permitted) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  return {
    allowed: true,
    grant: {
      workspaceId,
      actorId: caller.actorId,
      isDeploymentAdministrator: caller.actorAuthority.isDeploymentAdministrator,
      ...(caller.reader === undefined ? {} : { reader: caller.reader }),
    },
  };
}

function authorizeGateDecisionRequest(
  ctx: StorageReadContext,
  workspaceId: string,
  gateId: string,
  actorId: string,
  actorAuthority: GateActorAuthority,
  reader?: StorageCaller | undefined
): StorageAuthorityDecision<GateWriteGrant> {
  if (actorAuthority.policyPermits !== true || actorAuthority.policyVersionId.trim().length === 0) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  if (reader !== undefined && (reader.kind !== 'user' || reader.userId !== actorId)) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  const isMemberOrAdmin =
    actorAuthority.isDeploymentAdministrator ||
    hasLiveWorkspaceMemberAuthority(ctx.tx, workspaceId, actorId);
  if (!isMemberOrAdmin) {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  const row = selectGateRow(ctx.tx, gateId);
  if (row) {
    if (row.workspace_id !== workspaceId) {
      return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
    }
    if (
      reader !== undefined &&
      !isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, {
        actorId,
        isDeploymentAdministrator: actorAuthority.isDeploymentAdministrator,
        reader,
      })
    ) {
      return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
    }
    if (
      !authorizeGateDecider(ctx.tx, row, actorId, actorAuthority, {
        requirePendingValidity: row.state === 'pending',
      })
    ) {
      return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
    }
  }
  return {
    allowed: true,
    grant: {
      workspaceId,
      actorId,
      isDeploymentAdministrator: actorAuthority.isDeploymentAdministrator,
      allowSensitive: true,
    },
  };
}

/** What a person decided about one Gate, in the form in which each command asks for it. */
const decided = {
  approval: (row: StoredGateRow) => ({
    approvalRequestId: row.request_id,
    decision: row.state === 'resolved' ? row.resolution : null,
    threadId: row.thread_id,
    turnId: row.raising_turn_id,
    workspaceId: row.workspace_id,
  }),
  answer: (row: StoredGateRow, answers: unknown) => ({
    answers,
    threadId: row.thread_id,
    userInputRequestId: row.request_id,
    workspaceId: row.workspace_id,
  }),
  withdrawal: (row: StoredGateRow) => ({
    pendingRequestId: row.request_id,
    threadId: row.thread_id,
    workspaceId: row.workspace_id,
  }),
};

const respondedInput = (input: RespondGateInput) => ({
  approvalRequestId: input.approvalRequestId,
  decision: input.decision,
  threadId: input.threadId,
  turnId: input.turnId,
  workspaceId: input.workspaceId,
});

const answeredInput = (input: AnswerGateInput) => ({
  answers: input.answers,
  threadId: input.threadId,
  userInputRequestId: input.userInputRequestId,
  workspaceId: input.workspaceId,
});

const withdrawnInput = (input: WithdrawGateInput) => ({
  pendingRequestId: input.pendingRequestId,
  threadId: input.threadId,
  workspaceId: input.workspaceId,
});

/** What the person who ended a Gate must have left behind, or null when nobody ended it. */
function evidenceOf(row: StoredGateRow): {
  readonly actorId: string | null;
  readonly at: string | null;
  readonly action: string;
  readonly outcome: 'succeeded' | 'denied';
  /** The Items that may show it. Another Turn than the raising one names a withdrawal differently. */
  readonly steps: readonly GateItemStep[];
  readonly itemType: Item['type'];
} | null {
  if (row.ending === 'withdrawn')
    return {
      actorId: row.ending_actor_id,
      at: row.ended_at,
      action: 'gate.withdraw',
      outcome: 'denied',
      steps: ['withdrawn', 'ending'],
      itemType: 'status',
    };
  if (row.state !== 'resolved') return null;
  const decision = { actorId: row.deciding_actor_id, at: row.decided_at };
  return row.kind === 'approval'
    ? {
        ...decision,
        action: 'gate.respond',
        outcome: row.resolution === 'granted' ? 'succeeded' : 'denied',
        steps: ['decision'],
        itemType: 'approval-decision',
      }
    : {
        ...decision,
        action: 'gate.answer',
        outcome: 'succeeded',
        steps: ['answer'],
        itemType: 'user-input-response',
      };
}

/** Whether the Audit tells the same as the Gate, and the Item too once a Turn has shown it. */
function isEvidenced(tx: StorageReadTx, row: StoredGateRow): boolean {
  const evidence = evidenceOf(row);
  if (!evidence) return false;
  const { action, actorId, at, itemType, outcome, steps } = evidence;
  const audits = tx.all<{ action: string; outcome: string; actorId: string; occurred_at: string }>(
    `SELECT action, outcome, json_extract(actor_json, '$.id') AS actorId, occurred_at
     FROM audit_events
     WHERE resource = ? AND action IN ('gate.respond', 'gate.answer', 'gate.withdraw')`,
    `gate:${row.request_id}`
  );
  const [audit] = audits;
  if (
    audits.length !== 1 ||
    audit?.action !== action ||
    audit.outcome !== outcome ||
    audit.actorId !== actorId ||
    audit.occurred_at !== at
  )
    return false;
  // Until a later Turn starts, nothing shows the end of a request that no Turn waited for.
  if (row.publication_turn_id === null) return true;
  const items = tx.all<{ readonly causationId: string; readonly type: string }>(
    `SELECT json_extract(identity_json, '$.causationId') AS causationId,
            json_extract(identity_json, '$.type') AS type
     FROM control_product_entries
     WHERE kind = 'item' AND is_current = 1 AND turn_id = ?
       AND id IN (${steps.map(() => '?').join(', ')})`,
    row.publication_turn_id,
    ...steps.map((step) => gateItemId(row.request_id, step))
  );
  const [item] = items;
  return items.length === 1 && item?.causationId === row.request_item_id && item.type === itemType;
}

/**
 * Finds the decision that this request made, when no valid receipt tells about it. The commit of a
 * decision names its Gate and its request, and a decided Gate never changes. They prove what was asked
 * when the Audit and the Item of the decision tell the same.
 *
 * A receipt that is missing before its time is damage, and then no answer is safe.
 *
 * @param earlier What the Gate says was asked, or null when another command ended it.
 */
function findEarlierDecision(
  tx: StorageReadTx,
  { gateId, requestId }: { readonly gateId: string; readonly requestId: string },
  expired: StoredIdempotencyReceipt | null,
  earlier: (row: StoredGateRow) => unknown,
  now: unknown
): EarlierRequest {
  const commit = tx.get(
    `SELECT 1 FROM lifecycle_original_commits
     WHERE object_name = 'Gate' AND original_key IN (?, ?)`,
    `gate:G_1:${gateId}:${requestId}`,
    `gate:G_2:${gateId}:${requestId}`
  );
  if (!commit) return 'never-happened';
  const row = selectGateRow(tx, gateId);
  const receiptIsDue =
    !expired &&
    !(
      Date.parse(row?.decided_at ?? row?.ended_at ?? '') + DEFAULT_IDEMPOTENCY_TTL_MS <=
      Date.now()
    );
  if (!row || receiptIsDue || !isEvidenced(tx, row))
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'earlier-decision',
      stage: 'replay',
    });
  return compareWithEarlier(gateId, earlier(row), now);
}

/** Lifecycle subjects that ending one Gate changes: the Gate, its Item, and a Turn that waits for it. */
function gateEndingEffects(
  tx: StorageReadTx,
  input: {
    readonly requestId: string;
    readonly expectedUpdatedAt: string;
    readonly expectedTurnRevision: number | undefined;
    readonly expectedGeneration: number;
  },
  ending: {
    readonly gate: 'Approved' | 'Denied';
    readonly step: GateItemStep;
    readonly turn: 'Queued' | 'Cancelled' | 'Failed';
  },
  execution?: {
    readonly coreTx?: StorageReadTx | undefined;
    readonly nanohostTx?: StorageReadTx | undefined;
    readonly nanohostUnavailable?: boolean | undefined;
    readonly dataRoot?: string | undefined;
    readonly now?: string | undefined;
  }
): LifecycleEffect[] {
  const gate = selectGateRow(tx, input.requestId);
  if (!gate) return [];
  const effects: LifecycleEffect[] = [
    {
      object: 'Gate',
      subjectKey: { requestId: input.requestId },
      expectedVersion: input.expectedUpdatedAt,
      endsIn: [ending.gate],
    },
    ...goalDecisionEffects(tx, gate, ending.gate === 'Approved', execution),
  ];
  const turn = tx.get<StoredTurnRow>(
    `SELECT id, thread_id, status, schema_version, revision, record_json,
            admission_order, thread_read_order
     FROM control_turns WHERE id = ?`,
    gate.raising_turn_id
  );
  if (!turn || isEndedTurn(turn.status as TurnState)) return effects;
  // Only a Turn that waits for this Gate receives its outcome, so only it shows the outcome.
  if (!isOwningWaitingGateOnTurn(turn, gate.request_id)) return effects;
  effects.push({
    object: 'Item',
    subjectKey: { id: gateItemId(input.requestId, ending.step) },
    endsIn: ['Complete'],
  });
  const subjectKey = { id: turn.id };
  if (ending.turn === 'Queued') {
    effects.push({
      object: 'Turn',
      subjectKey,
      expectedVersion: input.expectedTurnRevision,
      endsIn: ['Queued'],
    });
    return effects;
  }
  const reader = {
    tx,
    owner: { kind: 'workspace' as const, workspaceId: gate.workspace_id },
    contentRoot: null,
  };
  const outcome = ending.turn === 'Failed' ? 'failed' : 'cancelled';
  for (const effect of endTurnEffects(reader, turn.id, { outcome })) {
    // This Gate ends by its own step, and the Turn at the version that the request named.
    if (effect.object === 'Gate' && effect.subjectKey.requestId === gate.request_id) continue;
    effects.push(
      effect.object === 'Turn' ? { ...effect, expectedVersion: input.expectedTurnRevision } : effect
    );
  }
  return effects;
}

/** One line for lists that show a user-input request without its questions. */
function promptOfQuestions(questions: readonly unknown[] | undefined): string {
  const first = questions?.[0] as { readonly question?: unknown } | undefined;
  return typeof first?.question === 'string' ? first.question : '';
}

/** A Gate step writes short bodies only, so it needs no directory for large ones. */
function gateWriter(tx: StorageWriteTx, workspaceId: string, now: string): HistoryWriter {
  return { tx, owner: { kind: 'workspace', workspaceId }, contentRoot: null, now, requestId: null };
}

/** Item fields that a Gate step decides; the shared writer owns the rest. */
type GateItemFields = { readonly type: Item['type'] } & Readonly<Record<string, unknown>>;

/**
 * Records one step of a Gate in its Turn's history, as a sealed Item that every reader knows.
 *
 * Execution facts (claim, disposition, policy version) stay on the Gate and in the audit. An outcome
 * is recorded here only when this Turn waits for it, so that it receives it. Any other outcome is
 * recorded by the later Turn that receives it, or by the closeout of its Thread (`A-PRT-68`).
 */
function appendGateItem(
  tx: StorageWriteTx,
  gate: Pick<StoredGateRow, 'workspace_id' | 'thread_id' | 'raising_turn_id'>,
  now: string,
  itemId: string,
  fields: GateItemFields,
  contentRoot: string | null = null
): void {
  const turn = tx.get<{ status: string }>(
    'SELECT status FROM control_turns WHERE id = ?',
    gate.raising_turn_id
  );
  if (turn && isEndedTurn(turn.status as TurnState)) return;
  const writer = { ...gateWriter(tx, gate.workspace_id, now), contentRoot };
  const { owner } = writer;
  putItem(writer, {
    ingress: 'core',
    ...fields,
    id: itemId,
    owner,
    threadId: gate.thread_id,
    turnId: gate.raising_turn_id,
    status: 'completed',
    createdAt: now,
    completedAt: now,
  } as Item);
}

function queueDeadlineForT5(
  readTx: StorageReadTx,
  workspaceId: string,
  thread: RawThreadRow,
  turnRecord: Readonly<Record<string, unknown>>,
  nowIso: string
): { readonly queueDeadlineAt: string } {
  const ws = readTx.get(`SELECT 1 FROM control_workspaces WHERE id = ?`, workspaceId);
  if (!ws || thread.status !== 'active') {
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 't5-workspace-thread',
      stage: 'apply',
    });
  }
  const nowMs = parseIsoMs(nowIso);
  if (nowMs === null) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 't5-now',
      stage: 'apply',
    });
  }
  const turnDeadlineMs =
    typeof turnRecord.deadlineAt === 'string' ? parseIsoMs(turnRecord.deadlineAt) : null;
  if (turnDeadlineMs !== null && nowMs >= turnDeadlineMs) {
    throw new StorageOperationRefusalError('pending_request_expired', {
      owner: 'History',
      check: 't5-turn-deadline',
      stage: 'apply',
    });
  }
  const queueDeadlineMs =
    turnDeadlineMs !== null
      ? Math.min(nowMs + DEFAULT_QUEUE_DEADLINE_MS, turnDeadlineMs)
      : nowMs + DEFAULT_QUEUE_DEADLINE_MS;
  return { queueDeadlineAt: new Date(queueDeadlineMs).toISOString() };
}

/**
 * Single deduplicated `T5` (`Waiting -> Queued`) transition helper invoked ONLY for the owning
 * blocking Gate on a Waiting Turn (G-A3, G-A5, G-B4).
 */
function transitionOwningTurnT5(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly gateRequestId: string;
    readonly generation: number | undefined;
    readonly requestId: string;
    readonly expectedTurnRevision: number;
    readonly decision: 'granted' | 'denied' | 'answered';
    readonly now: string;
  }
): void {
  runLifecycleTransition(tx, {
    object: 'Turn',
    ownerModule: 'History',
    edgeId: 'T5',
    evidence: { generation: input.generation },
    subjectKey: { id: input.turnId },
    expectedVersion: input.expectedTurnRevision,
    originalKey: `turn:T5:${input.turnId}:${input.requestId}`,
    requestId: input.requestId,
    committedAt: input.now,
    decide: (readTx, currentTurn) => {
      if (currentTurn.thread_id !== input.threadId) {
        throw new StorageOperationRefusalError('pending_request_parent_invalid', {
          owner: 'History',
          check: 't5-thread-match',
          stage: 'apply',
        });
      }
      const { thread } = loadLiveParentTurn(
        readTx,
        input.workspaceId,
        input.threadId,
        currentTurn.id
      );
      const record = decodeStoredTurnRow(currentTurn).record;
      if (record.waitingGateId !== input.gateRequestId) {
        throw new StorageOperationRefusalError('pending_request_parent_invalid', {
          owner: 'History',
          check: 't5-owning-gate',
          stage: 'apply',
        });
      }
      const { queueDeadlineAt } = queueDeadlineForT5(
        readTx,
        input.workspaceId,
        thread,
        record,
        input.now
      );
      const nextRecord = { ...record };
      delete nextRecord.waitingGateId;
      nextRecord.lastGateDecision = input.decision;
      nextRecord.queueDeadlineAt = queueDeadlineAt;
      nextRecord.updatedAt = input.now;
      return { authorized: true, patch: { record: nextRecord } };
    },
    intent: (_before, after) => ({
      turnId: after.id,
      gateRequestId: input.gateRequestId,
      decision: input.decision,
      revision: after.revision,
    }),
  });
}

export function mapGateLifecycleError(error: unknown): never {
  if (error instanceof LifecycleGateError) {
    if (error.code === 'authority_denied') {
      throw new StorageOperationRefusalError(
        WORKSPACE_ACCESS_DENIED.code,
        { owner: 'History', check: 'lifecycle-authority', stage: 'apply' },
        { cause: error }
      );
    }
    if (error.code === 'terminal_state_immutable' || error.code === 'state_mismatch') {
      throw new StorageOperationRefusalError(
        'pending_request_already_decided',
        { owner: 'History', check: 'lifecycle-state', stage: 'apply' },
        { cause: error }
      );
    }
    if (error.code === 'revision_conflict' || error.code === 'generation_conflict') {
      throw new StorageOperationRefusalError(
        'pending_request_conflict',
        { owner: 'History', check: 'lifecycle-version', stage: 'apply' },
        { cause: error }
      );
    }
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner: 'History', check: 'lifecycle-gate', stage: 'apply' },
      { cause: error }
    );
  }
  throw error;
}

/**
 * Projects a persisted Gate record onto the public `ApprovalRequest` contract shape (G-A4).
 *
 * Keeps the retained SQLite CHECK format unchanged while publishing distinct public statuses:
 * `'pending'`, `'granted'`, `'denied'`, `'withdrawn'`, `'expired'`, and `'superseded'`.
 */
export function projectApprovalRequest(record: GateRecord): ApprovalRequest | null {
  if (record.kind !== 'approval') return null;
  const status: ApprovalRequest['status'] =
    record.state === 'pending'
      ? 'pending'
      : record.state === 'resolved' && record.resolution === 'granted'
        ? 'granted'
        : record.ending === 'withdrawn'
          ? 'withdrawn'
          : record.ending === 'invalidated'
            ? record.invalidatingEvent === 'superseded'
              ? 'superseded'
              : 'expired'
            : 'denied';
  return ApprovalRequestSchema.parse({
    id: record.requestId,
    workspaceId: record.workspaceId,
    threadId: record.threadId,
    turnId: record.raisingTurnId,
    kind: record.approvalKind ?? 'permission',
    status,
    title: record.title ?? 'Approval required',
    description: record.description ?? 'Approval required.',
    createdAt: record.createdAt,
    resolvedAt: record.decidedAt ?? record.endedAt ?? null,
  });
}

/** Projects a persisted Gate record onto the public `PendingRequestOutcome` contract shape. */
export function projectGateOutcome(record: GateRecord): PendingRequestOutcome {
  return PendingRequestOutcomeSchema.parse({
    requestId: record.requestId,
    workspaceId: record.workspaceId,
    threadId: record.threadId,
    state: record.state,
    resolution: record.resolution,
    ending: record.ending,
  });
}

/** Validates required Gate input facts before admitting a tool-raised pending request. */
export function preflightPendingRequest(input: {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly kind: 'approval' | 'user-input';
  readonly responsibleUserId: string;
}): void {
  if (!input.requestId.trim() || !input.workspaceId.trim() || !input.threadId.trim()) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'Pending request requires requestId, workspaceId, and threadId.',
      400
    );
  }
  if (!input.responsibleUserId.trim()) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'Pending request requires a responsible user.',
      400
    );
  }
}

// ---------------------------------------------------------------------------
// Sealed History storage operation bundle (assembled in Entry storage-worker-entry.ts)
// ---------------------------------------------------------------------------

/**
 * Sealed History bundle for `Gate` operations on the Workspace SQLite family.
 * Exported through History port P190 and registered ONLY by `storage-worker-entry.ts`.
 * Contains ZERO raw SQL writes to protected tables — all Gate, Turn, and Item writes execute
 * exclusively through `runObjectFactWrite` and `runLifecycleTransition`.
 */
/** Lifecycle subjects of a write that raises a request. */
export function gateCreationEffects(
  input: Pick<CreateGateInput, 'requestId' | 'requestItemId'> &
    (
      | { readonly blocking: false }
      | Pick<CreateGateInput, 'raisingTurnId' | 'expectedTurnRevision' | 'blocking'>
    )
): LifecycleEffect[] {
  return [
    { object: 'Gate', subjectKey: { requestId: input.requestId }, endsIn: ['Pending'] },
    { object: 'Item', subjectKey: { id: input.requestItemId }, endsIn: ['Complete'] },
    ...(input.blocking === false
      ? []
      : [
          {
            object: 'Turn' as const,
            subjectKey: { id: input.raisingTurnId },
            expectedVersion: input.expectedTurnRevision,
            endsIn: ['Waiting'],
          },
        ]),
  ];
}

/** How many requests of one Thread may wait for a person at the same time (`A-PRT-63`). */
export const OPEN_REQUESTS_PER_THREAD = 16;

/**
 * Raises a request in the transaction of its cause: the Gate, its Item and, when it blocks, the Turn
 * that waits. The operation that calls it declares `gateCreationEffects`.
 */
export function createGateInTx(ctx: StorageWriteContext, input: CreateGateInput): void {
  if (input.kind === 'user-input' && !UserInputQuestionsSchema.safeParse(input.questions).success)
    throw new StorageOperationRefusalError('invalid_request');
  const now = input.now ?? ctx.now;
  assertSelectedGeneration(ctx.generation, input.expectedGeneration);
  const { turn } = loadLiveParentTurn(
    ctx.readTx,
    input.workspaceId,
    input.threadId,
    input.raisingTurnId
  );
  const blocking = input.blocking !== false;
  if (blocking && turn.status !== 'Running') {
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 'parent-turn-running',
      stage: 'execute',
    });
  }
  if (blocking && hasOpenItemOnTurn(ctx.readTx, turn.id)) {
    // T4 guard (G-A5): zero Open Items may exist in the Turn when transitioning Running -> Waiting.
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 'turn-open-items',
      stage: 'execute',
    });
  }
  if (!blocking && turn.status !== 'Running' && turn.status !== 'Waiting') {
    throw new StorageOperationRefusalError('pending_request_parent_invalid', {
      owner: 'History',
      check: 'parent-turn-active',
      stage: 'execute',
    });
  }
  const open = ctx.readTx.get<{ readonly count: number }>(
    `SELECT count(*) AS count FROM pending_requests WHERE thread_id = ? AND state = 'pending'`,
    input.threadId
  );
  if ((open?.count ?? 0) >= OPEN_REQUESTS_PER_THREAD)
    throw new StorageOperationRefusalError('request_limit_reached', {
      owner: 'History',
      check: 'thread-open-requests',
      stage: 'execute',
    });
  const expiresAt = resolveClampedExpiresAt(now, input.expiresAt, turn);
  const responsibleMembershipRevision = readActiveWorkspaceMemberRevision(
    ctx.readTx,
    input.workspaceId,
    input.responsibleUserId
  );
  if (responsibleMembershipRevision === null) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'History',
      check: 'responsible-member',
      stage: 'execute',
    });
  }
  const authContextJson = JSON.stringify({
    expiresAt,
    ...(input.policyVersionId && input.policyVersionId.trim().length > 0
      ? { policyVersionId: input.policyVersionId }
      : {}),
    responsibleMembershipRevision,
  });

  try {
    // Step 1: Birth Gate(Pending) exclusively through the shared runner.
    const { record: createdRow } = runObjectFactWrite(ctx.tx, {
      kind: 'create',
      object: 'Gate',
      ownerModule: 'History',
      subjectKey: { requestId: input.requestId },
      initialState: 'Pending',
      originalKey: `gate:create:${input.requestId}`,
      requestId: input.requestId,
      committedAt: now,
      decide: (readTx) => ({
        authorized: hasLiveWorkspaceMemberAuthority(
          readTx,
          input.workspaceId,
          input.responsibleUserId
        ),
        data: {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          raisingTurnId: input.raisingTurnId,
          requestItemId: input.requestItemId,
          kind: input.kind,
          requesterKind: input.requesterKind,
          agentId: input.agentId ?? null,
          launchId: input.launchId ?? null,
          responsibleUserId: input.responsibleUserId,
          serverId: input.call?.serverId ?? null,
          catalogRevision: input.call?.catalogRevision ?? null,
          schemaSnapshotId: input.call?.schemaSnapshotId ?? null,
          toolName: input.call?.toolName ?? input.toolName ?? null,
          canonicalArgumentsJson: input.call?.canonicalArgumentsJson ?? null,
          argumentsDigest: input.call?.argumentsDigest ?? null,
          packageDigest: input.call?.packageDigest ?? null,
          policyDecisionId: input.call?.policyDecisionId ?? null,
          authorizationContextJson: authContextJson,
          governedIntentJson: input.governedIntent ? JSON.stringify(input.governedIntent) : null,
          questionsJson: input.questions ? JSON.stringify(input.questions) : null,
          assistantHandoffJson: input.assistantHandoff
            ? JSON.stringify(input.assistantHandoff)
            : null,
          approvalKind: input.approval?.kind ?? null,
          title: input.approval?.title ?? null,
          description: input.approval?.description ?? null,
          createdAt: now,
          updatedAt: now,
        },
      }),
      intent: (row) => ({
        requestId: row.request_id,
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        raisingTurnId: row.raising_turn_id,
        kind: row.kind,
        expiresAt,
        generation: ctx.generation,
      }),
    });

    // Step 2 (A-PRT-55, T4): Append instant-Complete request Item via runner in same tx.
    appendGateItem(
      ctx.tx,
      {
        workspace_id: input.workspaceId,
        thread_id: input.threadId,
        raising_turn_id: input.raisingTurnId,
      },
      now,
      input.requestItemId,
      input.kind === 'approval'
        ? {
            type: 'approval-request',
            approvalRequestId: input.requestId,
            title: input.approval?.title ?? 'Approval required',
            description: input.approval?.description ?? 'Approval required.',
            kind: input.approval?.kind ?? 'permission',
          }
        : {
            type: 'user-input-request',
            responsibleUserId: input.responsibleUserId,
            userInputRequestId: input.requestId,
            prompt: input.prompt ?? promptOfQuestions(input.questions),
            questions: input.questions ?? [],
            ...(input.assistantHandoff ? { assistantHandoff: input.assistantHandoff } : {}),
          },
      input.contentRoot
    );

    // Step 3 (T4): Transition blocking parent Turn Running -> Waiting via runner in same tx.
    if (blocking) {
      runLifecycleTransition(ctx.tx, {
        object: 'Turn',
        ownerModule: 'History',
        edgeId: 'T4',
        subjectKey: { id: turn.id },
        expectedVersion: input.expectedTurnRevision,
        originalKey: `turn:T4:${input.raisingTurnId}:${input.requestId}`,
        requestId: input.requestId,
        committedAt: now,
        decide: (readTx, currentTurn) => {
          if (hasOpenItemOnTurn(readTx, currentTurn.id)) {
            throw new StorageOperationRefusalError('pending_request_parent_invalid', {
              owner: 'History',
              check: 'turn-open-items',
              stage: 'apply',
            });
          }
          const nextRecord = { ...decodeStoredTurnRow(currentTurn).record };
          const nowMs = parseIsoMs(now);
          const deadlineMs =
            typeof nextRecord.deadlineAt === 'string' ? parseIsoMs(nextRecord.deadlineAt) : null;
          if (nowMs === null || (deadlineMs !== null && nowMs >= deadlineMs)) {
            throw new StorageOperationRefusalError('pending_request_expired', {
              owner: 'History',
              check: 't4-turn-deadline',
              stage: 'apply',
            });
          }
          nextRecord.waitingGateId = input.requestId;
          nextRecord.updatedAt = now;
          return { authorized: true, patch: { record: nextRecord } };
        },
        intent: (_before, after) => ({
          turnId: after.id,
          waitingGateId: input.requestId,
          revision: after.revision,
        }),
      });
    }

    // Step 4: Ancillary audit event (non-protected table, zero protected permits open).
    const record = rowToGateRecord(createdRow);
    writeGateAuditInTx(ctx.tx, {
      workspaceId: record.workspaceId,
      threadId: record.threadId,
      turnId: record.raisingTurnId,
      itemId: record.requestItemId,
      requestId: record.requestId,
      actorKind: 'user',
      actorId: record.responsibleUserId,
      action: 'gate.create',
      outcome: 'succeeded',
      summary: `Created ${record.kind} gate ${record.requestId}.`,
      now,
    });
  } catch (error) {
    mapGateLifecycleError(error);
  }
}

const InboxRequestSchema = InboxAuthorityReadSchema.extend({
  requestId: z.string().min(1),
  threadId: z.string().min(1),
  itemId: z.string().min(1),
  kind: z.enum(['approval', 'question']),
});
type InboxRequest = z.infer<typeof InboxRequestSchema>;

function inboxWitness(ctx: StorageReadContext, input: InboxRequest) {
  const { workspaceId, threadId, owner } = input;
  const row = selectGateRow(ctx.tx, input.requestId);
  if (
    !row ||
    row.workspace_id !== workspaceId ||
    row.state !== 'pending' ||
    row.kind !== (input.kind === 'question' ? 'user-input' : 'approval') ||
    row.thread_id !== threadId ||
    row.request_item_id !== input.itemId ||
    row.responsible_user_id !== owner ||
    !isResponsibleUserCurrent(ctx.tx, row) ||
    !isThreadVisibleToCaller(ctx.tx, workspaceId, threadId, { actorId: owner })
  )
    return null;
  const audience = readThreadAudienceInTx(ctx.tx, { kind: 'workspace', workspaceId }, threadId);
  const facts = readInboxAuthorityInTx(ctx, input);
  return audience && facts ? { ...facts, audience } : null;
}

export const gateStorageOperations = defineOwnerStorageOperations('History', {
  inboxRequest: {
    kind: 'read',
    op: 'gate.inbox-request',
    families: ['workspace'],
    readsCore: true,
    validateInput: (value: unknown) => InboxRequestSchema.parse(value),
    bindSubject: (input: InboxRequest) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: InboxRequest) =>
      hasLiveWorkspaceMemberAuthority(ctx.tx, input.workspaceId, input.owner)
        ? { allowed: true as const, grant: input.owner }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) => value as ReturnType<typeof inboxWitness>,
    handler: inboxWitness,
  },
  create: {
    kind: 'write',
    op: 'gate.create',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: (_ctx, input: CreateGateInput) => gateCreationEffects(input),
    validateInput: (payload: unknown): CreateGateInput => {
      const obj = assertObjectRecord(payload, 'CreateGateInput');
      assertNonEmptyString(obj.requestId, 'requestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.raisingTurnId, 'raisingTurnId');
      assertNonEmptyString(obj.requestItemId, 'requestItemId');
      assertNonEmptyString(obj.responsibleUserId, 'responsibleUserId');
      if (obj.kind !== 'approval' && obj.kind !== 'user-input') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'gate-kind',
          stage: 'validate',
        });
      }
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      if (obj.call !== undefined) {
        // Only an agent has a call that waits. Nobody would run one for a person or an Automation.
        if (obj.requesterKind === 'person' || obj.requesterKind === 'automation') {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'History',
            check: 'call-requester',
            stage: 'validate',
          });
        }
        const callObj = assertObjectRecord(obj.call, 'call');
        validateCapturedCallTuple(
          assertNonEmptyString(callObj.serverId, 'call.serverId'),
          assertNonEmptyString(callObj.toolName, 'call.toolName'),
          assertNonEmptyString(callObj.canonicalArgumentsJson, 'call.canonicalArgumentsJson'),
          assertNonEmptyString(callObj.argumentsDigest, 'call.argumentsDigest')
        );
      }
      return payload as CreateGateInput;
    },
    bindSubject: (input: CreateGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: CreateGateInput): StorageAuthorityDecision<GateWriteGrant> => {
      if (!hasLiveWorkspaceMemberAuthority(ctx.tx, input.workspaceId, input.responsibleUserId)) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const thread = ctx.tx.get<{ readonly status: string }>(
        `SELECT status FROM control_threads WHERE id = ? AND workspace_id = ?`,
        input.threadId,
        input.workspaceId
      );
      if (!thread || thread.status !== 'active') {
        return { allowed: false, refusal: 'pending_request_parent_invalid' };
      }
      if (
        !isThreadVisibleToCaller(ctx.tx, input.workspaceId, input.threadId, {
          actorId: input.responsibleUserId,
        })
      ) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return {
        allowed: true,
        grant: {
          workspaceId: input.workspaceId,
          actorId: input.responsibleUserId,
          isDeploymentAdministrator: false,
          allowSensitive: true,
        },
      };
    },
    validateOutput: validateGateRecordOutput,
    answer: {
      requested: (_ctx, input: CreateGateInput) => input.requestId,
      key: (record: GateRecord) => record.requestId,
      project: (tx, input: CreateGateInput) =>
        rowToGateRecord(selectGateRow(tx, input.requestId) as StoredGateRow),
    },
    receipt: { mode: 'none' },
    handler: createGateInTx,
  },

  respond: {
    kind: 'write',
    op: 'gate.respond',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item', 'Agent', 'Task', 'Goal'],
    readsCore: true,
    readsNanoHost: 'optional',
    effects: (ctx, input: RespondGateInput): LifecycleEffect[] =>
      gateEndingEffects(
        ctx.tx,
        { ...input, requestId: input.approvalRequestId },
        {
          gate: input.decision === 'granted' ? 'Approved' : 'Denied',
          step: 'decision',
          turn: 'Queued',
        },
        {
          coreTx: ctx.coreTx,
          nanohostTx: ctx.nanohostTx,
          nanohostUnavailable: ctx.nanohostUnavailable,
          dataRoot: ctx.dataRoot,
          now: input.now ?? ctx.now,
        }
      ),
    validateInput: (payload: unknown): RespondGateInput => {
      const obj = assertObjectRecord(payload, 'RespondGateInput');
      assertNonEmptyString(obj.approvalRequestId, 'approvalRequestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.turnId, 'turnId');
      assertNonEmptyString(obj.actorId, 'actorId');
      assertNonEmptyString(obj.requestId, 'requestId');
      assertNonEmptyString(obj.expectedUpdatedAt, 'expectedUpdatedAt');
      assertActorAuthority(obj.actorAuthority);
      if (obj.decision !== 'granted' && obj.decision !== 'denied') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'approval-decision',
          stage: 'validate',
        });
      }
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      if (obj.reader !== undefined) parseStorageCaller(obj.reader);
      return payload as RespondGateInput;
    },
    bindSubject: (input: RespondGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: RespondGateInput): StorageAuthorityDecision<GateWriteGrant> => {
      return authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.approvalRequestId,
        input.actorId,
        input.actorAuthority,
        input.reader
      );
    },
    validateOutput: validateGateRecordOutput,
    answer: {
      requested: (_ctx, input: RespondGateInput) => input.approvalRequestId,
      key: (record: GateRecord) => record.requestId,
      project: (readTx, input: RespondGateInput, { receipt }): GateRecord => {
        const row = selectGateRow(readTx, input.approvalRequestId);
        if (
          !row ||
          row.kind !== 'approval' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId ||
          row.raising_turn_id !== input.turnId
        ) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'History',
            check: 'answer-row',
            stage: 'project',
          });
        }
        assertLinkedRequestItemPresent(readTx, row);
        if (
          row.state !== 'resolved' ||
          (row.resolution !== 'granted' && row.resolution !== 'denied')
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-state',
            stage: 'project',
          });
        }
        const canonicalRowHash = sha256CanonicalJson(decided.approval(row));
        if (receipt && canonicalRowHash !== receipt.inputHash) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-hash',
            stage: 'project',
          });
        }
        return rowToGateRecord(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'approval.respond',
      keyFromInput: (input: RespondGateInput) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          approvalRequestId: input.approvalRequestId,
        },
        semanticInput: respondedInput(input),
        responseKind: 'approval',
        responseId: input.approvalRequestId,
      }),
      authorizeReplay: (ctx, input: RespondGateInput): StorageAuthorityDecision<GateWriteGrant> => {
        const row = selectGateRow(ctx.tx, input.approvalRequestId);
        if (
          !row ||
          row.kind !== 'approval' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId ||
          row.raising_turn_id !== input.turnId
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          input.reader !== undefined &&
          !isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, {
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            reader: input.reader,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          !authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority, {
            requirePendingValidity: false,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return {
          allowed: true,
          grant: {
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            allowSensitive: true,
          },
        };
      },
      checkPriorEffectOnMiss: (readTx, input: RespondGateInput, expired) =>
        findEarlierDecision(
          readTx,
          { gateId: input.approvalRequestId, requestId: input.requestId },
          expired,
          decided.approval,
          respondedInput(input)
        ),
    },
    handler: (ctx, input: RespondGateInput): void => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const existing = selectGateRow(ctx.readTx, input.approvalRequestId);
      if (!existing) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'History',
          check: 'gate-present',
          stage: 'load',
        });
      }
      const edgeId = input.decision === 'granted' ? 'G_1' : 'G_2';
      let owningWaitingTurnId: string | null = null;

      try {
        // Step 1: Transition Gate via exclusive runner.
        const { after: updatedRow } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId,
          subjectKey: { requestId: input.approvalRequestId },
          expectedVersion: input.expectedUpdatedAt,
          originalKey: `gate:${edgeId}:${input.approvalRequestId}:${input.requestId}`,
          requestId: input.requestId,
          committedAt: now,
          decide: (readTx, current) => {
            if (current.kind !== 'approval') {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-kind',
                stage: 'load',
              });
            }
            if (
              current.workspace_id !== input.workspaceId ||
              current.thread_id !== input.threadId ||
              current.raising_turn_id !== input.turnId
            ) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            assertLinkedRequestItemPresent(readTx, current);
            const accepts = input.decision === 'granted' && definitionReviewOf(current) !== null;
            const authorized =
              authorizeGateDecider(readTx, current, input.actorId, input.actorAuthority, {
                requirePendingValidity: true,
              }) &&
              // A tool server is the business of an administrator, also when a member asked.
              (!accepts || input.actorAuthority.isDeploymentAdministrator);
            if (current.state !== 'pending') {
              return {
                authorized,
                patch: {
                  ...(input.decision === 'denied' ? { outcome: 'denied' as const } : {}),
                  claim: 'finished',
                  updatedAt: now,
                },
              };
            }
            assertGateNotExpired(current, now);
            const { turn } = loadLiveParentTurn(
              readTx,
              current.workspace_id,
              current.thread_id,
              current.raising_turn_id
            );
            if (!isTurnDecidableForGate(turn.status, current)) {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
            if (isOwningWaitingGateOnTurn(turn, current.request_id)) {
              if (
                !Number.isSafeInteger(input.expectedTurnRevision) ||
                input.expectedTurnRevision !== turn.revision
              ) {
                throw new StorageOperationRefusalError('pending_request_conflict', {
                  owner: 'History',
                  check: 'parent-turn-revision',
                  stage: 'apply',
                });
              }
              owningWaitingTurnId = turn.id;
            }

            // G-A2: Preserve distinct command-intent (remains unclaimed for owner consumption) vs
            // captured agent call (validated call tuple + deterministic execution_call_id).
            const isCommandIntent =
              current.kind === 'approval' &&
              current.server_id === null &&
              current.governed_intent_json !== null;
            const isCapturedAgentCall = current.server_id !== null;
            if (isCapturedAgentCall) {
              validateCapturedCallTuple(
                current.server_id,
                current.tool_name,
                current.canonical_arguments_json,
                current.arguments_digest
              );
            }

            let claim: StoredGateRow['claim'];
            let executionCallId: string | null = null;
            let disposition: StoredGateRow['disposition'] = null;
            let dispositionReason: string | null = null;
            if (input.decision === 'granted') {
              if (accepts || goalIntentOf(current)) {
                // Its subject is in this database, so the command runs in this same write.
                claim = 'finished';
                disposition = 'approved-executed';
              } else if (isCommandIntent) {
                claim = 'unclaimed';
              } else if (isCapturedAgentCall) {
                claim = 'claimed';
                executionCallId = executionCallIdForGate(current.request_id);
              } else {
                claim = 'unclaimed';
              }
            } else {
              claim = 'finished';
              disposition = 'denied-not-executed';
              dispositionReason = 'approval-denied';
            }

            return {
              authorized,
              patch: {
                publicationTurnId: owningWaitingTurnId,
                ...(input.decision === 'denied' ? { outcome: 'denied' as const } : {}),
                decidingActorKind: 'user',
                decidingActorId: input.actorId,
                decidingActorContextJson: decidingActorContext(input),
                decidedAt: now,
                claim,
                executionCallId,
                disposition,
                dispositionReason,
                updatedAt: now,
              },
            };
          },
          intent: (_before, after) => ({
            requestId: after.request_id,
            decision: input.decision,
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            claim: after.claim,
            executionCallId: after.execution_call_id,
            disposition: after.disposition,
            generation: ctx.generation,
          }),
        });

        // Step 3 (G-A3, G-A5): Transition owning Waiting Turn via deduplicated T5 helper.
        if (owningWaitingTurnId !== null) {
          transitionOwningTurnT5(ctx.tx, {
            workspaceId: updatedRow.workspace_id,
            threadId: updatedRow.thread_id,
            turnId: owningWaitingTurnId,
            gateRequestId: updatedRow.request_id,
            requestId: input.requestId,
            expectedTurnRevision: input.expectedTurnRevision,
            generation: ctx.generation,
            decision: input.decision,
            now,
          });
        }

        // After the Turn moved: a received answer may also mark its source as external.
        if (owningWaitingTurnId !== null) {
          appendGateItem(ctx.tx, updatedRow, now, gateItemId(updatedRow.request_id, 'decision'), {
            type: 'approval-decision',
            ingress: 'api',
            actor: { kind: 'user', id: input.actorId },
            causationId: updatedRow.request_item_id,
            approvalRequestId: updatedRow.request_id,
            decision: input.decision,
            decidedAt: now,
          });
        }

        applyGoalDecision(ctx.tx, updatedRow, {
          reader: input.reader,
          dataRoot: ctx.dataRoot,
          coreTx: ctx.coreTx,
          nanohostTx: ctx.nanohostTx,
          nanohostUnavailable: ctx.nanohostUnavailable,
          approved: input.decision === 'granted',
          now,
          requestId: input.requestId,
          generation: input.expectedGeneration,
        });
        if (input.decision === 'granted') acceptReviewedDefinition(ctx.tx, updatedRow);

        // Step 4: Ancillary audit event (non-protected table, zero protected permits open).
        const record = rowToGateRecord(updatedRow);
        writeGateAuditInTx(ctx.tx, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
          actorKind: 'user',
          actorId: input.actorId,
          action: 'gate.respond',
          outcome: input.decision === 'granted' ? 'succeeded' : 'denied',
          summary: `Approval gate ${record.requestId} ${input.decision} by ${input.actorId}.`,
          now,
        });
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  answer: {
    kind: 'write',
    op: 'gate.answer',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: (ctx, input: AnswerGateInput): LifecycleEffect[] =>
      gateEndingEffects(
        ctx.tx,
        { ...input, requestId: input.userInputRequestId },
        { gate: 'Approved', step: 'answer', turn: 'Queued' }
      ),
    validateInput: (payload: unknown): AnswerGateInput => {
      const obj = assertObjectRecord(payload, 'AnswerGateInput');
      if (!AnswerUserInputRequestSchema.shape.answers.safeParse(obj.answers).success)
        throw new StorageOperationRefusalError('invalid_request');
      assertNonEmptyString(obj.userInputRequestId, 'userInputRequestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.actorId, 'actorId');
      assertNonEmptyString(obj.requestId, 'requestId');
      assertNonEmptyString(obj.expectedUpdatedAt, 'expectedUpdatedAt');
      assertActorAuthority(obj.actorAuthority);
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      if (obj.reader !== undefined) parseStorageCaller(obj.reader);
      return payload as AnswerGateInput;
    },
    bindSubject: (input: AnswerGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: AnswerGateInput): StorageAuthorityDecision<GateWriteGrant> => {
      return authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.userInputRequestId,
        input.actorId,
        input.actorAuthority,
        input.reader
      );
    },
    validateOutput: validateGateRecordOutput,
    answer: {
      requested: (_ctx, input: AnswerGateInput) => input.userInputRequestId,
      key: (record: GateRecord) => record.requestId,
      project: (readTx, input: AnswerGateInput, { receipt }): GateRecord => {
        const row = selectGateRow(readTx, input.userInputRequestId);
        if (
          !row ||
          row.kind !== 'user-input' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId
        ) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'History',
            check: 'answer-row',
            stage: 'project',
          });
        }
        assertLinkedRequestItemPresent(readTx, row);
        if (
          row.state !== 'resolved' ||
          row.resolution !== 'answered' ||
          row.answer_map_json === null
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-state',
            stage: 'project',
          });
        }
        let parsedAnswers: unknown;
        try {
          parsedAnswers = JSON.parse(row.answer_map_json);
        } catch (cause) {
          throw new StorageOperationRefusalError(
            'recovery_required',
            {
              owner: 'History',
              check: 'answer-answers-json',
              stage: 'project',
            },
            { cause }
          );
        }
        const canonicalRowHash = sha256CanonicalJson(decided.answer(row, parsedAnswers));
        if (receipt && canonicalRowHash !== receipt.inputHash) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-hash',
            stage: 'project',
          });
        }
        return rowToGateRecord(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'user_input.answer',
      keyFromInput: (input: AnswerGateInput) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          userInputRequestId: input.userInputRequestId,
        },
        semanticInput: answeredInput(input),
        responseKind: 'pending_request',
        responseId: input.userInputRequestId,
      }),
      authorizeReplay: (ctx, input: AnswerGateInput): StorageAuthorityDecision<GateWriteGrant> => {
        const row = selectGateRow(ctx.tx, input.userInputRequestId);
        if (
          !row ||
          row.kind !== 'user-input' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          input.reader !== undefined &&
          !isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, {
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            reader: input.reader,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          !authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority, {
            requirePendingValidity: false,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return {
          allowed: true,
          grant: {
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            allowSensitive: true,
          },
        };
      },
      checkPriorEffectOnMiss: (readTx, input: AnswerGateInput, expired) =>
        findEarlierDecision(
          readTx,
          { gateId: input.userInputRequestId, requestId: input.requestId },
          expired,
          (row) =>
            row.resolution === 'answered' && row.answer_map_json !== null
              ? decided.answer(row, JSON.parse(row.answer_map_json))
              : null,
          answeredInput(input)
        ),
    },
    handler: (ctx, input: AnswerGateInput): void => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const existing = selectGateRow(ctx.readTx, input.userInputRequestId);
      if (!existing) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'History',
          check: 'gate-present',
          stage: 'load',
        });
      }
      let owningWaitingTurnId: string | null = null;

      try {
        const { after: updatedRow } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_1',
          subjectKey: { requestId: input.userInputRequestId },
          expectedVersion: input.expectedUpdatedAt,
          originalKey: `gate:G_1:${input.userInputRequestId}:${input.requestId}`,
          requestId: input.requestId,
          committedAt: now,
          decide: (readTx, current) => {
            if (current.kind !== 'user-input') {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-kind',
                stage: 'load',
              });
            }
            if (
              current.workspace_id !== input.workspaceId ||
              current.thread_id !== input.threadId
            ) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            const authorized = authorizeGateDecider(
              readTx,
              current,
              input.actorId,
              input.actorAuthority,
              { requirePendingValidity: true }
            );
            if (current.state !== 'pending') {
              return { authorized, patch: { claim: 'finished', updatedAt: now } };
            }
            assertGateNotExpired(current, now);
            const { turn } = loadLiveParentTurn(
              readTx,
              current.workspace_id,
              current.thread_id,
              current.raising_turn_id
            );
            if (!isTurnDecidableForGate(turn.status, current)) {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
            if (isOwningWaitingGateOnTurn(turn, current.request_id)) {
              if (
                !Number.isSafeInteger(input.expectedTurnRevision) ||
                input.expectedTurnRevision !== turn.revision
              ) {
                throw new StorageOperationRefusalError('pending_request_conflict', {
                  owner: 'History',
                  check: 'parent-turn-revision',
                  stage: 'apply',
                });
              }
              owningWaitingTurnId = turn.id;
            }
            if (authorized) {
              const item = requirePendingQuestion({ ...ctx, tx: readTx }, current);
              if (item.questions.some(({ isSecret }) => isSecret))
                throw new StorageOperationRefusalError('secret_input_not_supported');
              if (
                Object.keys(input.answers).length !== item.questions.length ||
                item.questions.some(({ id }) => !Object.hasOwn(input.answers, id))
              )
                throw new StorageOperationRefusalError('invalid_request');
            }
            return {
              authorized,
              patch: {
                publicationTurnId: owningWaitingTurnId,
                decidingActorKind: 'user',
                decidingActorId: input.actorId,
                decidingActorContextJson: decidingActorContext(input),
                decidedAt: now,
                answerMapJson: JSON.stringify(input.answers),
                claim: 'finished',
                updatedAt: now,
              },
            };
          },
          intent: (_before, after) => ({
            requestId: after.request_id,
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            answeredKeys: Object.keys(input.answers).sort(),
            generation: ctx.generation,
          }),
        });

        if (owningWaitingTurnId !== null) {
          transitionOwningTurnT5(ctx.tx, {
            workspaceId: updatedRow.workspace_id,
            threadId: updatedRow.thread_id,
            turnId: owningWaitingTurnId,
            gateRequestId: updatedRow.request_id,
            requestId: input.requestId,
            expectedTurnRevision: input.expectedTurnRevision,
            generation: ctx.generation,
            decision: 'answered',
            now,
          });
        }

        // After the Turn moved: a received answer may also mark its source as external.
        if (owningWaitingTurnId !== null) {
          appendGateItem(ctx.tx, updatedRow, now, gateItemId(updatedRow.request_id, 'answer'), {
            type: 'user-input-response',
            ingress: 'api',
            actor: { kind: 'user', id: input.actorId },
            causationId: updatedRow.request_item_id,
            userInputRequestId: updatedRow.request_id,
            answers: input.answers,
            answeredAt: now,
          });
        }

        const record = rowToGateRecord(updatedRow);
        writeGateAuditInTx(ctx.tx, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
          actorKind: 'user',
          actorId: input.actorId,
          action: 'gate.answer',
          outcome: 'succeeded',
          summary: `User-input gate ${record.requestId} answered by ${input.actorId}.`,
          now,
        });
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  withdraw: {
    kind: 'write',
    op: 'gate.withdraw',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item', 'Agent', 'Task', 'Goal'],
    effects: (ctx, input: WithdrawGateInput): LifecycleEffect[] =>
      gateEndingEffects(
        ctx.tx,
        { ...input, requestId: input.pendingRequestId },
        { gate: 'Denied', step: 'withdrawn', turn: 'Cancelled' }
      ),
    validateInput: (payload: unknown): WithdrawGateInput => {
      const obj = assertObjectRecord(payload, 'WithdrawGateInput');
      assertNonEmptyString(obj.pendingRequestId, 'pendingRequestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.actorId, 'actorId');
      assertNonEmptyString(obj.requestId, 'requestId');
      assertNonEmptyString(obj.expectedUpdatedAt, 'expectedUpdatedAt');
      assertActorAuthority(obj.actorAuthority);
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      if (obj.reader !== undefined) parseStorageCaller(obj.reader);
      return payload as WithdrawGateInput;
    },
    bindSubject: (input: WithdrawGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: WithdrawGateInput): StorageAuthorityDecision<GateWriteGrant> =>
      authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.pendingRequestId,
        input.actorId,
        input.actorAuthority,
        input.reader
      ),
    validateOutput: validateGateRecordOutput,
    answer: {
      requested: (_ctx, input: WithdrawGateInput) => input.pendingRequestId,
      key: (record: GateRecord) => record.requestId,
      project: (readTx, input: WithdrawGateInput, { receipt }): GateRecord => {
        const row = selectGateRow(readTx, input.pendingRequestId);
        if (!row || row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'History',
            check: 'answer-row',
            stage: 'project',
          });
        }
        assertLinkedRequestItemPresent(readTx, row);
        if (row.state !== 'ended' || row.ending !== 'withdrawn') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-state',
            stage: 'project',
          });
        }
        const canonicalRowHash = sha256CanonicalJson(decided.withdrawal(row));
        if (receipt && canonicalRowHash !== receipt.inputHash) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'answer-hash',
            stage: 'project',
          });
        }
        return rowToGateRecord(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'pending_request.withdraw',
      keyFromInput: (input: WithdrawGateInput) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          pendingRequestId: input.pendingRequestId,
        },
        semanticInput: withdrawnInput(input),
        responseKind: 'pending_request',
        responseId: input.pendingRequestId,
      }),
      authorizeReplay: (
        ctx,
        input: WithdrawGateInput
      ): StorageAuthorityDecision<GateWriteGrant> => {
        const row = selectGateRow(ctx.tx, input.pendingRequestId);
        if (!row || row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          input.reader !== undefined &&
          !isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, {
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            reader: input.reader,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          !authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority, {
            requirePendingValidity: false,
          })
        ) {
          return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return {
          allowed: true,
          grant: {
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            isDeploymentAdministrator: input.actorAuthority.isDeploymentAdministrator,
            allowSensitive: true,
          },
        };
      },
      checkPriorEffectOnMiss: (readTx, input: WithdrawGateInput, expired) =>
        findEarlierDecision(
          readTx,
          { gateId: input.pendingRequestId, requestId: input.requestId },
          expired,
          (row) => (row.ending === 'withdrawn' ? decided.withdrawal(row) : null),
          withdrawnInput(input)
        ),
    },
    handler: (ctx, input: WithdrawGateInput): void => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const existing = selectGateRow(ctx.readTx, input.pendingRequestId);
      if (!existing) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'History',
          check: 'gate-present',
          stage: 'load',
        });
      }
      let owningWaitingTurnId: string | null = null;

      try {
        const { after: updatedRow } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          subjectKey: { requestId: input.pendingRequestId },
          expectedVersion: input.expectedUpdatedAt,
          originalKey: `gate:G_2:${input.pendingRequestId}:${input.requestId}`,
          requestId: input.requestId,
          committedAt: now,
          decide: (readTx, current) => {
            if (
              current.workspace_id !== input.workspaceId ||
              current.thread_id !== input.threadId
            ) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            if (current.kind !== 'user-input' || current.state !== 'pending')
              assertLinkedRequestItemPresent(readTx, current);
            const authorized = authorizeGateDecider(
              readTx,
              current,
              input.actorId,
              input.actorAuthority,
              { requirePendingValidity: true }
            );
            if (current.state !== 'pending') {
              return {
                authorized,
                patch: { outcome: 'withdrawn', claim: 'finished', updatedAt: now },
              };
            }
            assertGateNotExpired(current, now);
            const { turn } = loadLiveParentTurn(
              readTx,
              current.workspace_id,
              current.thread_id,
              current.raising_turn_id
            );
            if (!isTurnDecidableForGate(turn.status, current)) {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
            if (isOwningWaitingGateOnTurn(turn, current.request_id)) {
              if (
                !Number.isSafeInteger(input.expectedTurnRevision) ||
                input.expectedTurnRevision !== turn.revision
              ) {
                throw new StorageOperationRefusalError('pending_request_conflict', {
                  owner: 'History',
                  check: 'parent-turn-revision',
                  stage: 'apply',
                });
              }
              owningWaitingTurnId = turn.id;
            }
            if (authorized && current.kind === 'user-input')
              requirePendingQuestion({ ...ctx, tx: readTx }, current);
            const disposition = current.kind === 'approval' ? 'denied-not-executed' : null;
            const dispositionReason = current.kind === 'approval' ? 'withdrawn' : null;
            return {
              authorized,
              patch: {
                publicationTurnId: owningWaitingTurnId,
                outcome: 'withdrawn',
                endingActorKind: 'user',
                endingActorId: input.actorId,
                endedAt: now,
                claim: 'finished',
                disposition,
                dispositionReason,
                updatedAt: now,
              },
            };
          },
          intent: (_before, after) => ({
            requestId: after.request_id,
            ending: 'withdrawn',
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            generation: ctx.generation,
          }),
        });

        if (owningWaitingTurnId !== null) {
          appendGateItem(ctx.tx, updatedRow, now, gateItemId(updatedRow.request_id, 'withdrawn'), {
            ...endingFields(updatedRow),
            causationId: updatedRow.request_item_id,
          });
        }

        // G-A3 + G-A5: ONLY the owning blocking Gate may cancel its Waiting Turn (T7),
        // recording unused budget release and clearing active Turn ownership.
        if (owningWaitingTurnId !== null) {
          endTurn(
            gateWriter(ctx.tx, updatedRow.workspace_id, now),
            owningWaitingTurnId,
            { outcome: 'cancelled', completedAt: now },
            {
              terminalReason: 'gate_withdrawn',
              budgetReleasedAt: now,
              agentTurnClearedAt: now,
              updatedAt: now,
            }
          );
        }

        applyGoalDecision(ctx.tx, updatedRow, {
          approved: false,
          now,
          requestId: input.requestId,
          generation: input.expectedGeneration,
        });

        const record = rowToGateRecord(updatedRow);
        writeGateAuditInTx(ctx.tx, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
          actorKind: 'user',
          actorId: input.actorId,
          action: 'gate.withdraw',
          outcome: 'denied',
          summary: `Gate ${record.requestId} withdrawn by ${input.actorId}.`,
          now,
        });
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  expire: {
    kind: 'write',
    op: 'gate.expire',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item', 'Agent', 'Task', 'Goal'],
    effects: (ctx, input: ExpireGateInput): LifecycleEffect[] =>
      gateEndingEffects(
        ctx.tx,
        { ...input, requestId: input.pendingRequestId },
        { gate: 'Denied', step: 'expired', turn: 'Failed' }
      ),
    validateInput: (payload: unknown): ExpireGateInput => {
      const obj = assertObjectRecord(payload, 'ExpireGateInput');
      assertNonEmptyString(obj.pendingRequestId, 'pendingRequestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.expectedUpdatedAt, 'expectedUpdatedAt');
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      return payload as ExpireGateInput;
    },
    bindSubject: (input: ExpireGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: ExpireGateInput): StorageAuthorityDecision<GateWriteGrant> => {
      const ws = ctx.tx.get(`SELECT 1 FROM control_workspaces WHERE id = ?`, input.workspaceId);
      if (!ws) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return {
        allowed: true,
        grant: {
          workspaceId: input.workspaceId,
          actorId: 'system:expiry-sweep',
          isDeploymentAdministrator: false,
          allowSensitive: true,
        },
      };
    },
    validateOutput: validateGateRecordOutput,
    answer: {
      requested: (_ctx, input: ExpireGateInput) => input.pendingRequestId,
      key: (record: GateRecord) => record.requestId,
      project: (tx, input: ExpireGateInput) =>
        rowToGateRecord(selectGateRow(tx, input.pendingRequestId) as StoredGateRow),
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ExpireGateInput): void => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const existing = selectGateRow(ctx.readTx, input.pendingRequestId);
      if (!existing) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'History',
          check: 'gate-present',
          stage: 'load',
        });
      }
      let owningWaitingTurnId: string | null = null;

      try {
        const { after: updatedRow } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          subjectKey: { requestId: input.pendingRequestId },
          expectedVersion: input.expectedUpdatedAt,
          originalKey: `gate:G_2:expire:${input.pendingRequestId}`,
          requestId: input.pendingRequestId,
          committedAt: now,
          decide: (readTx, current) => {
            if (
              current.workspace_id !== input.workspaceId ||
              current.thread_id !== input.threadId
            ) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            assertLinkedRequestItemPresent(readTx, current);
            if (current.state !== 'pending') {
              return {
                authorized: true,
                patch: { outcome: 'invalidated', claim: 'finished', updatedAt: now },
              };
            }
            const nowMs = parseIsoMs(now);
            const expiresAtMs = parseIsoMs(
              parseAuthorizationContext(current.authorization_context_json).expiresAt
            );
            if (nowMs === null || expiresAtMs === null || nowMs < expiresAtMs) {
              throw new StorageOperationRefusalError('pending_request_not_expired', {
                owner: 'History',
                check: 'gate-not-expired',
                stage: 'load',
              });
            }
            const turn = readTx.get<StoredTurnRow>(
              `SELECT id, thread_id, status, schema_version, revision, record_json,
                      admission_order, thread_read_order
               FROM control_turns
               WHERE id = ? AND thread_id = ?`,
              current.raising_turn_id,
              current.thread_id
            );
            if (turn && isOwningWaitingGateOnTurn(turn, current.request_id)) {
              if (
                !Number.isSafeInteger(input.expectedTurnRevision) ||
                input.expectedTurnRevision !== turn.revision
              ) {
                throw new StorageOperationRefusalError('pending_request_conflict', {
                  owner: 'History',
                  check: 'parent-turn-revision',
                  stage: 'apply',
                });
              }
              owningWaitingTurnId = turn.id;
            }
            const disposition = current.kind === 'approval' ? 'denied-not-executed' : null;
            return {
              authorized: true,
              patch: {
                publicationTurnId: owningWaitingTurnId,
                outcome: 'invalidated',
                invalidatingEvent: 'expired',
                endingActorKind: 'system',
                endingActorId: 'system:expiry-sweep',
                endedAt: now,
                claim: 'finished',
                disposition,
                dispositionReason: 'expired',
                updatedAt: now,
              },
            };
          },
          intent: (_before, after) => ({
            requestId: after.request_id,
            ending: 'invalidated',
            reason: 'expired',
            generation: ctx.generation,
          }),
        });

        if (owningWaitingTurnId !== null) {
          appendGateItem(ctx.tx, updatedRow, now, gateItemId(updatedRow.request_id, 'expired'), {
            ...endingFields(updatedRow),
            causationId: updatedRow.request_item_id,
          });
        }

        // G-A3 + G-A5: ONLY the owning blocking Gate fails its Waiting Turn (T6),
        // reconciling budget and clearing active Turn ownership.
        if (owningWaitingTurnId !== null) {
          endTurn(
            gateWriter(ctx.tx, updatedRow.workspace_id, now),
            owningWaitingTurnId,
            {
              outcome: 'failed',
              error: {
                code: 'pending_request_expired',
                message: 'The request that this Turn waited for expired.',
              },
              completedAt: now,
            },
            {
              failureKind: 'timeout',
              budgetReconciledAt: now,
              agentTurnClearedAt: now,
              updatedAt: now,
            }
          );
        }

        applyGoalDecision(ctx.tx, updatedRow, {
          approved: false,
          now,
          requestId: input.pendingRequestId,
          generation: input.expectedGeneration,
        });

        const record = rowToGateRecord(updatedRow);
        writeGateAuditInTx(ctx.tx, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
          actorKind: 'system',
          actorId: 'system:expiry-sweep',
          action: 'gate.expire',
          outcome: 'denied',
          summary: `Gate ${record.requestId} expired.`,
          now,
        });
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  /** A resolved request alone does not identify the command that resolved it. */
  settlement: {
    kind: 'read',
    op: 'gate.settlement',
    families: ['workspace'],
    validateInput: (payload: unknown): GateSettlementInput => {
      const obj = assertObjectRecord(payload, 'gate.settlement');
      if (obj.operation !== 'approval.respond' && obj.operation !== 'question.answer')
        throw new StorageOperationRefusalError('invalid_request');
      return {
        caller: assertReadCaller(obj.caller),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        commandId: assertNonEmptyString(obj.commandId, 'commandId'),
        operation: obj.operation,
      };
    },
    bindSubject: (input: GateSettlementInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: GateSettlementInput): StorageAuthorityDecision<GateReadGrant> =>
      authorizeWorkspaceReadCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => {
      if (typeof value !== 'boolean') throw new StorageOperationRefusalError('recovery_required');
      return value;
    },
    handler: ({ tx }, input: GateSettlementInput, grant: GateReadGrant) => {
      const row = selectGateRow(tx, input.requestId);
      if (
        !row ||
        row.workspace_id !== input.workspaceId ||
        row.thread_id !== input.threadId ||
        row.raising_turn_id !== input.turnId ||
        row.responsible_user_id !== grant.actorId ||
        row.deciding_actor_id !== grant.actorId ||
        row.deciding_actor_kind !== 'user' ||
        row.state !== 'resolved' ||
        !isThreadVisibleToCaller(tx, row.workspace_id, row.thread_id, grant)
      )
        return false;
      const approval = input.operation === 'approval.respond';
      if (
        approval
          ? row.kind !== 'approval' || row.resolution !== 'denied'
          : row.kind !== 'user-input' || row.resolution !== 'answered'
      )
        return false;
      const receipt = tx.get<{ createdAt: string; expiresAt: string | null }>(
        `SELECT created_at AS createdAt, expires_at AS expiresAt FROM idempotency_requests
         WHERE command_name=? AND request_id=? AND response_id=? AND response_kind=?`,
        approval ? 'approval.respond' : 'user_input.answer',
        input.commandId,
        input.requestId,
        approval ? 'approval' : 'pending_request'
      );
      // A-PRT-109: a permanent Channel reservation does not extend the native command receipt.
      if (!receipt?.expiresAt) return false;
      const created = Date.parse(receipt.createdAt);
      const expires = Date.parse(receipt.expiresAt);
      return expires > Date.now() && expires - created === DEFAULT_IDEMPOTENCY_TTL_MS;
    },
  },

  get: {
    kind: 'read',
    op: 'gate.get',
    families: ['workspace'],
    validateInput: (payload: unknown): GetGateInput => {
      const obj = assertObjectRecord(payload, 'gate.get');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        caller: assertReadCaller(obj.caller),
      };
    },
    bindSubject: (input: GetGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: GetGateInput): StorageAuthorityDecision<GateReadGrant> =>
      authorizeWorkspaceReadCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown, grant: GateReadGrant): GateRecord | null =>
      value === null ? null : validateGateRecordOutput(value, grant),
    handler: (ctx, input: GetGateInput, grant: GateReadGrant): GateRecord | null => {
      const row = selectGateRow(ctx.tx, input.requestId);
      if (!row || row.workspace_id !== input.workspaceId) return null;
      if (!isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, grant)) return null;
      return projectGateRecordForCaller(rowToGateRecord(row), grant);
    },
  },

  list: {
    kind: 'read',
    op: 'gate.list',
    families: ['workspace'],
    validateInput: (payload: unknown): ListGatesInput => {
      const obj = assertObjectRecord(payload, 'gate.list');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      const threadIds =
        obj.threadIds === undefined
          ? undefined
          : assertList(obj.threadIds).map((id) => assertNonEmptyString(id, 'threadId'));
      const caller = assertReadCaller(obj.caller);
      return {
        workspaceId,
        threadIds,
        state: obj.state === 'pending' ? 'pending' : undefined,
        caller,
      };
    },
    bindSubject: (input: ListGatesInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: ListGatesInput): StorageAuthorityDecision<GateReadGrant> =>
      authorizeWorkspaceReadCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown, grant: GateReadGrant): GateRecord[] => {
      if (!Array.isArray(value)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'output-list',
          stage: 'project',
        });
      }
      return value.map((item) => validateGateRecordOutput(item, grant));
    },
    handler: (ctx, input: ListGatesInput, grant: GateReadGrant): GateRecord[] => {
      const rows = ctx.tx.all<StoredGateRow>(
        `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
         WHERE workspace_id = ? AND state = coalesce(?, state)
           AND (? OR thread_id IN (SELECT value FROM json_each(?)))
         ORDER BY created_at ASC, request_id ASC`,
        input.workspaceId,
        input.state ?? null,
        input.threadIds ? 0 : 1,
        JSON.stringify(input.threadIds ?? [])
      );
      const reader = openHistoryReaderInTx(ctx, {
        owner: { kind: 'workspace', workspaceId: input.workspaceId },
      });
      const visible: GateRecord[] = [];
      for (const row of rows) {
        if (!isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, grant)) continue;
        visible.push(projectGateRecordForCaller(gateForDisplay(reader, row), grant));
      }
      return visible;
    },
  },

  lineage: {
    kind: 'read',
    op: 'gate.lineage',
    families: ['workspace'],
    validateInput: (payload: unknown): GateLineageInput => {
      const obj = assertObjectRecord(payload, 'gate.lineage');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
        caller: assertReadCaller(obj.caller),
      };
    },
    bindSubject: (input: GateLineageInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: GateLineageInput): StorageAuthorityDecision<GateReadGrant> =>
      authorizeWorkspaceReadCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown, grant: GateReadGrant): GateLineage | null => {
      if (value === null) return null;
      const obj = assertObjectRecord(value, 'GateLineage');
      assertNonEmptyString(obj.requestId, 'requestId');
      if (obj.workspaceId !== grant.workspaceId) {
        throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
          owner: 'History',
          check: 'lineage-workspace',
          stage: 'project',
        });
      }
      return value as GateLineage;
    },
    handler: (ctx, input: GateLineageInput, grant: GateReadGrant): GateLineage | null => {
      const row = ctx.tx.get<{
        requestId: string;
        workspaceId: string;
        threadId: string;
        raisingTurnId: string;
        kind: 'approval' | 'user-input';
        responsibleUserId: string;
        state: 'pending' | 'resolved' | 'ended';
        updatedAt: string;
        authCtxJson: string | null;
        parentTurnStatus: string | null;
        parentTurnRevision: number | null;
      }>(
        `SELECT p.request_id AS requestId, p.workspace_id AS workspaceId, p.thread_id AS threadId,
                p.raising_turn_id AS raisingTurnId, p.kind, p.responsible_user_id AS responsibleUserId,
                p.state, p.updated_at AS updatedAt, p.authorization_context_json AS authCtxJson,
                t.status AS parentTurnStatus, t.revision AS parentTurnRevision
         FROM pending_requests p
         LEFT JOIN control_turns t ON t.id = p.raising_turn_id AND t.thread_id = p.thread_id
         WHERE p.request_id = ? AND p.workspace_id = ?`,
        input.requestId,
        input.workspaceId
      );
      if (!row) return null;
      if (!isThreadVisibleToCaller(ctx.tx, row.workspaceId, row.threadId, grant)) return null;
      return {
        requestId: row.requestId,
        workspaceId: row.workspaceId,
        threadId: row.threadId,
        raisingTurnId: row.raisingTurnId,
        kind: row.kind,
        responsibleUserId: row.responsibleUserId,
        state: row.state,
        updatedAt: row.updatedAt,
        expiresAt: parseAuthorizationContext(row.authCtxJson).expiresAt,
        parentTurnStatus: row.parentTurnStatus,
        parentTurnRevision: row.parentTurnRevision,
      };
    },
  },

  listDue: {
    kind: 'read',
    op: 'gate.list-due',
    families: ['workspace'],
    validateInput: (payload: unknown): ListDueGatesInput => {
      const obj = assertObjectRecord(payload, 'gate.list-due');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      const now = obj.now === undefined ? undefined : assertNonEmptyString(obj.now, 'now');
      const limit =
        obj.limit === undefined
          ? undefined
          : Number.isSafeInteger(obj.limit) && (obj.limit as number) > 0
            ? (obj.limit as number)
            : (() => {
                throw new StorageOperationRefusalError('invalid_request', {
                  owner: 'History',
                  check: 'list-due-limit',
                  stage: 'validate',
                });
              })();
      return { workspaceId, now, limit };
    },
    bindSubject: (input: ListDueGatesInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: ListDueGatesInput): StorageAuthorityDecision<GateReadGrant> => {
      const ws = ctx.tx.get(`SELECT 1 FROM control_workspaces WHERE id = ?`, input.workspaceId);
      if (!ws) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return {
        allowed: true,
        grant: {
          workspaceId: input.workspaceId,
          actorId: 'system:expiry-sweep',
          isDeploymentAdministrator: false,
        },
      };
    },
    validateOutput: (value: unknown, grant: GateReadGrant): DueGateExpiryEntry[] => {
      if (!Array.isArray(value)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'output-list-due',
          stage: 'project',
        });
      }
      for (const item of value) {
        const obj = assertObjectRecord(item, 'DueGateExpiryEntry');
        if (obj.workspaceId !== grant.workspaceId) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'History',
            check: 'list-due-workspace',
            stage: 'project',
          });
        }
      }
      return value as DueGateExpiryEntry[];
    },
    handler: (ctx, input: ListDueGatesInput): DueGateExpiryEntry[] => {
      const nowMs = parseIsoMs(input.now ?? new Date().toISOString());
      if (nowMs === null) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'list-due-now',
          stage: 'execute',
        });
      }
      const maxRows = Math.min(input.limit ?? 64, 256);
      const rows = ctx.tx.all<{
        requestId: string;
        workspaceId: string;
        threadId: string;
        raisingTurnId: string;
        updatedAt: string;
        authCtxJson: string | null;
        parentTurnRevision: number | null;
      }>(
        `SELECT p.request_id AS requestId, p.workspace_id AS workspaceId, p.thread_id AS threadId,
                p.raising_turn_id AS raisingTurnId, p.updated_at AS updatedAt,
                p.authorization_context_json AS authCtxJson,
                t.revision AS parentTurnRevision
         FROM pending_requests p
         LEFT JOIN control_turns t ON t.id = p.raising_turn_id AND t.thread_id = p.thread_id
         WHERE p.workspace_id = ? AND p.state = 'pending'
         ORDER BY p.created_at ASC, p.request_id ASC`,
        input.workspaceId
      );
      const due: DueGateExpiryEntry[] = [];
      for (const row of rows) {
        const expiresAt = parseAuthorizationContext(row.authCtxJson).expiresAt;
        const expMs = parseIsoMs(expiresAt);
        if (expiresAt === null || expMs === null || expMs > nowMs) continue;
        due.push({
          requestId: row.requestId,
          workspaceId: row.workspaceId,
          threadId: row.threadId,
          raisingTurnId: row.raisingTurnId,
          updatedAt: row.updatedAt,
          expiresAt,
          parentTurnRevision: row.parentTurnRevision ?? 0,
        });
        if (due.length >= maxRows) break;
      }
      return due;
    },
  },

  settleEndedTurns: {
    kind: 'write',
    op: 'gate.settle-ended-turns',
    families: ['workspace'],
    lifecycleObjects: ['Gate'],
    effects: (ctx): LifecycleEffect[] =>
      pendingGatesOfEndedTurns(ctx.tx).map(({ request_id: requestId }) => ({
        object: 'Gate',
        subjectKey: { requestId },
        endsIn: ['Denied'],
      })),
    validateInput: (payload: unknown): { readonly workspaceId: string } => {
      const obj = assertObjectRecord(payload, 'gate.settle-ended-turns');
      return { workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId') };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (
      ctx,
      input: { readonly workspaceId: string }
    ): StorageAuthorityDecision<GateWriteGrant> => {
      const ws = ctx.tx.get(`SELECT 1 FROM control_workspaces WHERE id = ?`, input.workspaceId);
      if (!ws) return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      return {
        allowed: true,
        grant: {
          workspaceId: input.workspaceId,
          actorId: 'system:turn-ending',
          isDeploymentAdministrator: false,
          allowSensitive: true,
        },
      };
    },
    validateOutput: (value: unknown): number => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'output-settle-ended-turns',
          stage: 'project',
        });
      }
      return value;
    },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx): number => {
      const stale = pendingGatesOfEndedTurns(ctx.tx);
      for (const gate of stale) {
        endPendingGate(ctx.tx, gate, {
          reason: 'cancelled',
          endingActor: { kind: 'system', id: 'system:turn-ending' },
          now: ctx.now,
        });
      }
      return stale.length;
    },
  },
});

/** Sealed operation tokens exported through History port P190. */
export const gateStorageOps = gateStorageOperations.ops;

/** A-COM-8: one generation-pinned read of the pending request, audience and current authority. */
export function readInboxWitness(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: InboxRequest,
  signal: AbortSignal
) {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.inboxRequest, input, {
    signal,
  });
}

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

export function workspaceIdFromTarget(target: StorageDbTarget<'workspace'>): string {
  if (!target.dbKey.startsWith('workspace:')) {
    throw new PendingRequestCommandError('invalid_request', 'Invalid workspace target key.', 400);
  }
  return target.dbKey.slice('workspace:'.length);
}

/** Creates a `Pending` Gate + request Item + blocking Turn `T4` atomically off-Main. */
export async function createGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: CreateGateInput,
  options?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
): Promise<GateRecord> {
  const client = getCoreStorageClient(dataRoot);
  const { value } = await client.write(target, gateStorageOps.create, input, options);
  return value;
}

/** Transitions an approval Gate (`G_1` Approved or `G_2` Denied) + bound effects atomically off-Main. */
export async function respondGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: RespondGateInput,
  options?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
): Promise<{ readonly replayed: boolean; readonly record: GateRecord }> {
  const client = getCoreStorageClient(dataRoot);
  const { replayed, value } = await client.write(target, gateStorageOps.respond, input, options);
  return { replayed, record: value };
}

/** Transitions a user-input Gate (`G_1` Approved / answered) + bound effects atomically off-Main. */
export async function answerGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: AnswerGateInput,
  options?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
): Promise<{ readonly replayed: boolean; readonly record: GateRecord }> {
  const client = getCoreStorageClient(dataRoot);
  const { replayed, value } = await client.write(target, gateStorageOps.answer, input, options);
  return { replayed, record: value };
}

/** Withdraws a pending Gate (`G_2` Denied / ended) + cancels owning Waiting Turn (`T7`) atomically off-Main. */
export async function withdrawGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: WithdrawGateInput,
  options?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
): Promise<{ readonly replayed: boolean; readonly record: GateRecord }> {
  const client = getCoreStorageClient(dataRoot);
  const { replayed, value } = await client.write(target, gateStorageOps.withdraw, input, options);
  return { replayed, record: value };
}

/** Expires an overdue Pending Gate (`G_2`) + fails owning Waiting Turn (`T6`) atomically off-Main. */
export async function expireGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: ExpireGateInput,
  options?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
): Promise<GateRecord> {
  const client = getCoreStorageClient(dataRoot);
  const { value } = await client.write(target, gateStorageOps.expire, input, options);
  return value;
}

/** Reads one caller-authorized Gate projection off the Main loop (A2). */
export async function getGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  requestId: string,
  caller: GateReadCaller
): Promise<GateRecord | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.get, {
    workspaceId: workspaceIdFromTarget(target),
    requestId,
    caller,
  });
}

/** Checks the original decision receipt without reading any answer content onto Main. */
export function gateDecisionRecorded(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: GateSettlementInput
): Promise<boolean> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.settlement, input);
}

/** Lists caller-authorized Gate projections for a Workspace (optionally only of some Threads) off the Main loop (A2). */
export async function listGates(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  workspaceId: string,
  caller: GateReadCaller,
  filter: Pick<ListGatesInput, 'threadIds' | 'state'> = {}
): Promise<GateRecord[]> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.list, {
    workspaceId,
    ...filter,
    caller,
  });
}

/** Reads caller-authorized minimal Gate lineage and independent version facts off the Main loop (A2). */
export async function readGateLineage(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  requestId: string,
  caller: GateReadCaller
): Promise<GateLineage | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.lineage, {
    workspaceId: workspaceIdFromTarget(target),
    requestId,
    caller,
  });
}

/**
 * Sweeps overdue Pending Gates on one selected Workspace off the Main loop (`G_2` + `T6`, G-A4).
 *
 * Skips concurrent decision/version conflicts cleanly so a racing human decision wins without error.
 */
export async function sweepExpiredGates(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  options?: { readonly now?: string | undefined; readonly limit?: number | undefined }
): Promise<GateRecord[]> {
  const now = options?.now ?? new Date().toISOString();
  const workspaceId = workspaceIdFromTarget(target);
  const due = await getCoreStorageClient(dataRoot).read(target, gateStorageOps.listDue, {
    workspaceId,
    now,
    limit: options?.limit,
  });
  const expired: GateRecord[] = [];
  for (const entry of due) {
    try {
      const record = await expireGate(dataRoot, target, {
        pendingRequestId: entry.requestId,
        workspaceId: entry.workspaceId,
        threadId: entry.threadId,
        expectedUpdatedAt: entry.updatedAt,
        expectedGeneration: target.generation,
        expectedTurnRevision: entry.parentTurnRevision,
        now,
      });
      expired.push(record);
    } catch (error) {
      if (
        (error instanceof OperationError || error instanceof PendingRequestCommandError) &&
        (error.code === 'pending_request_already_decided' ||
          error.code === 'pending_request_conflict' ||
          error.code === 'pending_request_not_expired')
      ) {
        continue;
      }
      throw error;
    }
  }
  return expired;
}

/**
 * Starts the bounded periodic Gate expiry sweep across all active selected Workspaces (G-A4).
 * Prevents overlapping ticks and returns a synchronous `stop()` handle.
 */
export function startGateExpirySweep(options: {
  readonly dataRoot: string;
  readonly listWorkspaceTargets: () =>
    | readonly StorageDbTarget<'workspace'>[]
    | Promise<readonly StorageDbTarget<'workspace'>[]>;
  readonly intervalMs?: number | undefined;
  readonly now?: (() => string) | undefined;
  /** Runs for each request that a sweep ended. */
  readonly onExpired?: ((gate: GateRecord) => Promise<void>) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
}): { readonly runOnce: () => Promise<GateRecord[]>; readonly stop: () => void } {
  let stopped = false;
  let inFlight: Promise<GateRecord[]> | null = null;
  const runOnce = async (): Promise<GateRecord[]> => {
    if (stopped) return [];
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const targets = await options.listWorkspaceTargets();
      const now = options.now?.() ?? new Date().toISOString();
      const results: GateRecord[] = [];
      for (const target of targets) {
        if (stopped) break;
        const swept = await sweepExpiredGates(options.dataRoot, target, { now });
        for (const gate of swept) await options.onExpired?.(gate);
        results.push(...swept);
      }
      return results;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const intervalMs = Math.max(
    10,
    Math.floor(options.intervalMs ?? DEFAULT_EXPIRY_SWEEP_INTERVAL_MS)
  );
  const sweep = () =>
    void runOnce().catch((error) => {
      options.onError?.(error);
    });
  // Requests that expired while Core was stopped end now, not one interval later.
  sweep();
  const timer = setInterval(sweep, intervalMs);
  timer.unref?.();

  return {
    runOnce,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * Ends any open request whose raising Turn is already terminal and cannot carry it any longer
 * (`A-POL-106`), across all active Workspaces at boot. Surviving requests on completed Turns stay
 * pending (`A-PRT-72`).
 */
export async function settleEndedTurnGates(dataRoot: string): Promise<void> {
  for (const target of await activeWorkspaceTargets(dataRoot)) {
    const workspaceId = workspaceIdFromTarget(target);
    try {
      await getCoreStorageClient(dataRoot).write(target, gateStorageOps.settleEndedTurns, {
        workspaceId,
      });
    } catch (error) {
      console.warn('Ended-turn pending requests of a Workspace could not be settled.', error);
    }
  }
}
