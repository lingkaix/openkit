import {
  ApprovalRequestSchema,
  allocateEntityId,
  LifecycleGateError,
  type PendingRequestOutcome,
  PendingRequestOutcomeSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { runLifecycleTransition, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { PendingRequestCommandError } from './pending-request-error.js';

type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** Default Gate TTL (24 hours) clamped against any bound parent Turn deadline. */
const DEFAULT_GATE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Verified deciding authority facts supplied from live admission/Policy evaluation on Main
 * (never from untrusted caller JSON) and re-checked inside the deciding SQLite transaction.
 */
export interface GateActorAuthority {
  readonly isDeploymentAdministrator: boolean;
  readonly policyPermits: boolean;
  readonly policyVersionId: string;
}

/** Authenticated caller authority required by every History Gate read operation (A2). */
export interface GateReadCaller {
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
}

interface GateReadGrant {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly isDeploymentAdministrator: boolean;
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
  readonly requesterKind:
    | 'worker'
    | 'assistant'
    | 'coordinator'
    | 'person'
    | 'automation'
    | 'external-agent';
  readonly agentId: string | null;
  readonly launchId: string | null;
  readonly responsibleUserId: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly resolution: 'granted' | 'denied' | 'answered' | null;
  readonly decidingActorKind: 'user' | 'system' | null;
  readonly decidingActorId: string | null;
  readonly decidedAt: string | null;
  readonly answerMap: Readonly<Record<string, unknown>> | null;
  readonly ending: 'withdrawn' | 'invalidated' | null;
  readonly endingActorKind: 'user' | 'system' | null;
  readonly endingActorId: string | null;
  readonly endedAt: string | null;
  readonly approvalKind: 'permission' | 'destructive-action' | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly questions: readonly unknown[] | null;
  readonly governedIntent: Readonly<Record<string, unknown>> | null;
  readonly expiresAt: string | null;
  readonly claim: 'unclaimed' | 'claimed' | 'finished';
  readonly disposition:
    | 'approved-executed'
    | 'denied-not-executed'
    | 'execution-error'
    | 'outcome-unknown'
    | null;
  readonly dispositionReason: string | null;
  readonly delivery: 'undelivered' | 'frozen' | 'delivered' | 'delivery-unknown' | 'closed-out';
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

/** Public History-owned projection of a Gate's bound parent Turn and its product Items. */
export interface GateParentTurnView {
  readonly turnId: string;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly revision: number;
  readonly record: Readonly<Record<string, unknown>>;
  readonly items: readonly {
    readonly id: string;
    readonly sequence: number;
    readonly revision: number;
    readonly type: string | null;
    readonly content: Readonly<Record<string, unknown>>;
  }[];
}

interface GetGateInput {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly caller: GateReadCaller;
}

interface ListGatesInput {
  readonly workspaceId: string;
  readonly threadId?: string | undefined;
  readonly caller: GateReadCaller;
}

interface GateLineageInput {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly caller: GateReadCaller;
}

interface ReadGateTurnInput {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly caller: GateReadCaller;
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
  readonly approval?:
    | {
        readonly kind: 'permission' | 'destructive-action';
        readonly title: string;
        readonly description: string;
      }
    | undefined;
  readonly questions?: readonly unknown[] | undefined;
  readonly governedIntent?: Readonly<Record<string, unknown>> | undefined;
  readonly now?: string | undefined;
}

export interface RespondGateInput {
  readonly approvalRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly decision: 'granted' | 'denied';
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  readonly requestId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

export interface AnswerGateInput {
  readonly userInputRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly answers: Readonly<Record<string, readonly [string]>>;
  readonly actorId: string;
  readonly actorAuthority: GateActorAuthority;
  readonly requestId: string;
  readonly expectedUpdatedAt: string;
  readonly expectedGeneration: number;
  readonly expectedTurnRevision: number;
  readonly now?: string | undefined;
}

export interface WithdrawGateInput {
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

interface RawGateRow {
  readonly request_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly raising_turn_id: string;
  readonly request_item_id: string;
  readonly kind: 'approval' | 'user-input';
  readonly requester_kind: GateRecord['requesterKind'];
  readonly agent_id: string | null;
  readonly launch_id: string | null;
  readonly responsible_user_id: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly resolution: 'granted' | 'denied' | 'answered' | null;
  readonly deciding_actor_kind: 'user' | 'system' | null;
  readonly deciding_actor_id: string | null;
  readonly decided_at: string | null;
  readonly answer_map_json: string | null;
  readonly ending: 'withdrawn' | 'invalidated' | null;
  readonly ending_actor_kind: 'user' | 'system' | null;
  readonly ending_actor_id: string | null;
  readonly ended_at: string | null;
  readonly approval_kind: 'permission' | 'destructive-action' | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly questions_json: string | null;
  readonly authorization_context_json: string | null;
  readonly governed_intent_json: string | null;
  readonly tool_name: string | null;
  readonly claim: GateRecord['claim'];
  readonly disposition: GateRecord['disposition'];
  readonly disposition_reason: string | null;
  readonly delivery: GateRecord['delivery'];
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawThreadRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly status: 'active' | 'archived';
  readonly revision: number;
}

interface RawTurnRow {
  readonly id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly revision: number;
  readonly record_json: string;
}

const SELECT_GATE_COLUMNS = `
  request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
  kind, requester_kind, agent_id, launch_id, responsible_user_id,
  state, resolution, deciding_actor_kind, deciding_actor_id, decided_at,
  answer_map_json, ending, ending_actor_kind, ending_actor_id, ended_at,
  approval_kind, title, description, questions_json, authorization_context_json,
  governed_intent_json, tool_name, claim, disposition, disposition_reason,
  delivery, created_at, updated_at
`;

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
  'decidedAt',
  'answerMap',
  'ending',
  'endingActorKind',
  'endingActorId',
  'endedAt',
  'approvalKind',
  'title',
  'description',
  'questions',
  'governedIntent',
  'expiresAt',
  'claim',
  'disposition',
  'dispositionReason',
  'delivery',
  'createdAt',
  'updatedAt',
]);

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
  };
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
      throw new StorageOperationRefusalError('workspace_access_denied', {
        owner: 'History',
        check: 'output-workspace',
        stage: 'project',
      });
    }
    const canSeeSensitive =
      ('allowSensitive' in grant && grant.allowSensitive) ||
      grant.isDeploymentAdministrator ||
      record.responsibleUserId === grant.actorId;
    if (!canSeeSensitive && (record.answerMap !== null || record.governedIntent !== null)) {
      throw new StorageOperationRefusalError('workspace_access_denied', {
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
  caller: { readonly actorId: string }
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
      return (
        typeof parsed.privateOwnerUserId === 'string' &&
        parsed.privateOwnerUserId === caller.actorId
      );
    }
    return true;
  } catch {
    return false;
  }
}

function projectGateRecordForCaller(row: RawGateRow, grant: GateReadGrant): GateRecord {
  const full = rowToGateRecord(row);
  const canSeeSensitive =
    grant.isDeploymentAdministrator || row.responsible_user_id === grant.actorId;
  if (canSeeSensitive) return full;
  return {
    ...full,
    answerMap: null,
    governedIntent: null,
  };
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
    return { allowed: false, refusal: 'workspace_access_denied' };
  }
  const permitted =
    caller.actorAuthority.isDeploymentAdministrator ||
    hasLiveWorkspaceMemberAuthority(ctx.tx, workspaceId, caller.actorId);
  if (!permitted) {
    return { allowed: false, refusal: 'workspace_access_denied' };
  }
  return {
    allowed: true,
    grant: {
      workspaceId,
      actorId: caller.actorId,
      isDeploymentAdministrator: caller.actorAuthority.isDeploymentAdministrator,
    },
  };
}

function authorizeGateDecisionRequest(
  ctx: StorageReadContext,
  workspaceId: string,
  gateId: string,
  actorId: string,
  actorAuthority: GateActorAuthority
): StorageAuthorityDecision<GateWriteGrant> {
  if (actorAuthority.policyPermits !== true || actorAuthority.policyVersionId.trim().length === 0) {
    return { allowed: false, refusal: 'workspace_access_denied' };
  }
  const isMemberOrAdmin =
    actorAuthority.isDeploymentAdministrator ||
    hasLiveWorkspaceMemberAuthority(ctx.tx, workspaceId, actorId);
  if (!isMemberOrAdmin) {
    return { allowed: false, refusal: 'workspace_access_denied' };
  }
  const row = selectGateRow(ctx.tx, gateId);
  if (row) {
    if (row.workspace_id !== workspaceId) {
      return { allowed: false, refusal: 'workspace_access_denied' };
    }
    if (!authorizeGateDecider(ctx.tx, row, actorId, actorAuthority)) {
      return { allowed: false, refusal: 'workspace_access_denied' };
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

function parseAuthorizationContext(raw: string | null): {
  readonly expiresAt: string | null;
  readonly policyVersionId: string | null;
} {
  if (!raw) return { expiresAt: null, policyVersionId: null };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
      policyVersionId: typeof parsed.policyVersionId === 'string' ? parsed.policyVersionId : null,
    };
  } catch {
    return { expiresAt: null, policyVersionId: null };
  }
}

function rowToGateRecord(row: RawGateRow): GateRecord {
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
    decidedAt: row.decided_at,
    answerMap: row.answer_map_json
      ? (JSON.parse(row.answer_map_json) as Readonly<Record<string, unknown>>)
      : null,
    ending: row.ending,
    endingActorKind: row.ending_actor_kind,
    endingActorId: row.ending_actor_id,
    endedAt: row.ended_at,
    approvalKind: row.approval_kind,
    title: row.title,
    description: row.description,
    questions: row.questions_json ? (JSON.parse(row.questions_json) as readonly unknown[]) : null,
    governedIntent: row.governed_intent_json
      ? (JSON.parse(row.governed_intent_json) as Readonly<Record<string, unknown>>)
      : null,
    expiresAt: authContext.expiresAt,
    claim: row.claim,
    disposition: row.disposition,
    dispositionReason: row.disposition_reason,
    delivery: row.delivery,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function gateLifecycleState(
  row: Pick<RawGateRow, 'state' | 'resolution'>
): 'Pending' | 'Approved' | 'Denied' {
  if (row.state === 'pending') return 'Pending';
  if (row.state === 'resolved' && (row.resolution === 'granted' || row.resolution === 'answered')) {
    return 'Approved';
  }
  return 'Denied';
}

function selectGateRow(tx: StorageReadTx, requestId: string): RawGateRow | undefined {
  return tx.get<RawGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`,
    requestId
  );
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

function loadLiveParentTurn(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): { readonly thread: RawThreadRow; readonly turn: RawTurnRow } {
  const thread = tx.get<RawThreadRow>(
    `SELECT id, workspace_id, status, revision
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
  const turn = tx.get<RawTurnRow>(
    `SELECT id, thread_id, status, revision, record_json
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

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim().length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function resolveClampedExpiresAt(
  nowIso: string,
  requestedExpiresAt: string | undefined,
  turnRecordJson: string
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
  try {
    const turnRecord = JSON.parse(turnRecordJson) as Record<string, unknown>;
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
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
  }
  return new Date(targetMs).toISOString();
}

function assertGateNotExpired(row: RawGateRow, nowIso: string): void {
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

/** Checks live Workspace membership in `workspace_members` inside the deciding transaction. */
function hasLiveWorkspaceMemberAuthority(
  tx: StorageReadTx,
  workspaceId: string,
  actorId: string
): boolean {
  const hasTable =
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_members'`) !==
    undefined;
  if (!hasTable) return false;
  const row = tx.get(
    `SELECT 1 FROM workspace_members
     WHERE workspace_id = ? AND user_id = ? AND status = 'active'
     LIMIT 1`,
    workspaceId,
    actorId
  );
  return row !== undefined;
}

/**
 * Enforces real deciding authority inside the SQLite transaction (A-PRT-54/61, A-POL-65, G_1/G_2):
 * - Policy must currently permit `approval.respond` (with a valid policyVersionId), AND
 * - Actor must be EITHER:
 *   (a) the responsible user with an active row in `workspace_members`, OR
 *   (b) a verified current deployment administrator.
 */
function authorizeGateDecider(
  tx: StorageReadTx,
  row: RawGateRow,
  actorId: string,
  authority: GateActorAuthority | undefined
): boolean {
  if (
    !authority ||
    authority.policyPermits !== true ||
    typeof authority.policyVersionId !== 'string' ||
    authority.policyVersionId.trim().length === 0
  ) {
    return false;
  }
  if (actorId === row.responsible_user_id) {
    return hasLiveWorkspaceMemberAuthority(tx, row.workspace_id, actorId);
  }
  return authority.isDeploymentAdministrator === true;
}

function checkPriorGateEffectOnReceiptMiss(
  tx: StorageReadTx,
  gateId: string,
  requestId: string,
  expiredReceipt: StoredIdempotencyReceipt | null
): void {
  const row = selectGateRow(tx, gateId);
  if (expiredReceipt !== null && row && row.state !== 'pending') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'expired-receipt-effect',
      stage: 'replay',
    });
  }
  const hasOriginalCommitTable =
    tx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_original_commits'`
    ) !== undefined;
  if (hasOriginalCommitTable) {
    const priorCommit = tx.get(
      `SELECT 1 FROM lifecycle_original_commits WHERE request_id = ? AND object_name = 'Gate' LIMIT 1`,
      requestId
    );
    if (priorCommit !== undefined) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'History',
        check: 'prior-original-commit',
        stage: 'replay',
      });
    }
  }
}

function appendControlItemInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly itemId: string;
    readonly type: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly content: Readonly<Record<string, unknown>>;
    readonly now: string;
  }
): void {
  runObjectFactWrite(tx, {
    kind: 'create',
    object: 'Item',
    ownerModule: 'History',
    subjectId: input.itemId,
    originalKey: `item-create:${input.itemId}`,
    requestId: input.requestId,
    committedState: 'Complete',
    recordOriginalCommit: false,
    committedAt: input.now,
    load: (readTx) => {
      const existing = readTx.get<{ readonly one: number }>(
        `SELECT 1 AS one FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
        input.itemId
      );
      return {
        versionEvidence: {
          kind: 'initial',
          existingRowPresent: existing !== undefined,
        },
        liveAuthority: true,
      };
    },
    apply: (writeTx) => {
      const seqRow = writeTx.get<{ readonly maxSeq: number }>(
        `SELECT COALESCE(MAX(sequence), 0) AS maxSeq
         FROM control_product_entries
         WHERE kind = 'item' AND turn_id = ?`,
        input.turnId
      );
      const sequence = (seqRow?.maxSeq ?? 0) + 1;
      writeTx.run(
        `INSERT INTO control_product_entries (
           kind, turn_id, sequence, id, revision, schema_version,
           content_json, identity_json, read_metadata_json
         ) VALUES ('item', ?, ?, ?, 1, 1, ?, ?, ?)`,
        input.turnId,
        sequence,
        input.itemId,
        JSON.stringify({ ...input.content, type: input.type, status: 'completed' }),
        JSON.stringify({
          id: input.itemId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          type: input.type,
          actor: { kind: 'user', id: input.actorId },
        }),
        JSON.stringify({
          requestId: input.requestId,
          status: 'completed',
          createdAt: input.now,
          completedAt: input.now,
        })
      );
      return input.itemId;
    },
  });
}

function countRemainingPendingGatesOnTurn(tx: StorageReadTx, turnId: string): number {
  const row = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count
     FROM pending_requests
     WHERE raising_turn_id = ? AND state = 'pending'`,
    turnId
  );
  return row?.count ?? 0;
}

function writeGateAuditInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly itemId: string;
    readonly requestId: string;
    readonly actorKind: 'user' | 'system';
    readonly actorId: string;
    readonly action: string;
    readonly outcome: 'succeeded' | 'denied';
    readonly summary: string;
    readonly now: string;
  }
): void {
  const hasAudit =
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'`) !==
    undefined;
  if (!hasAudit) return;
  tx.run(
    `INSERT INTO audit_events (
       schema_version, audit_event_id, workspace_id, thread_id, turn_id, item_id,
       request_id, actor_json, category, action, resource, outcome, severity,
       summary, created_at, occurred_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'approval', ?, ?, ?, 'info', ?, ?, ?)`,
    allocateEntityId('aud'),
    input.workspaceId,
    input.threadId,
    input.turnId,
    input.itemId,
    input.requestId,
    JSON.stringify({ kind: input.actorKind, id: input.actorId }),
    input.action,
    `gate:${input.requestId}`,
    input.outcome,
    input.summary,
    input.now,
    input.now
  );
}

function mapGateLifecycleError(error: unknown): never {
  if (error instanceof LifecycleGateError) {
    if (error.code === 'authority_denied') {
      throw new StorageOperationRefusalError(
        'workspace_access_denied',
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

/** Projects a persisted Gate record onto the public `ApprovalRequest` contract shape. */
export function projectApprovalRequest(record: GateRecord): ApprovalRequest | null {
  if (record.kind !== 'approval') return null;
  const status: ApprovalRequest['status'] =
    record.state === 'pending' ? 'pending' : record.resolution === 'granted' ? 'granted' : 'denied';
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
 * Exported through History port P189 and registered ONLY by `storage-worker-entry.ts`.
 */
export const gateStorageOperations = defineOwnerStorageOperations('History', {
  create: {
    kind: 'write',
    op: 'gate.create',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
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
      return payload as CreateGateInput;
    },
    bindSubject: (input: CreateGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: CreateGateInput): StorageAuthorityDecision<GateWriteGrant> => {
      if (!hasLiveWorkspaceMemberAuthority(ctx.tx, input.workspaceId, input.responsibleUserId)) {
        return { allowed: false, refusal: 'workspace_access_denied' };
      }
      const thread = ctx.tx.get<RawThreadRow>(
        `SELECT id, workspace_id, status, revision
         FROM control_threads WHERE id = ? AND workspace_id = ?`,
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
        return { allowed: false, refusal: 'workspace_access_denied' };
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
    receipt: { mode: 'none' },
    handler: (ctx, input: CreateGateInput): GateRecord => {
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
      if (!blocking && turn.status !== 'Running' && turn.status !== 'Waiting') {
        throw new StorageOperationRefusalError('pending_request_parent_invalid', {
          owner: 'History',
          check: 'parent-turn-active',
          stage: 'execute',
        });
      }
      const expiresAt = resolveClampedExpiresAt(now, input.expiresAt, turn.record_json);
      const authContextJson = JSON.stringify({
        expiresAt,
        policyVersionId: input.policyVersionId ?? 'default',
      });

      try {
        const { output } = runObjectFactWrite(ctx.tx, {
          kind: 'create',
          object: 'Gate',
          ownerModule: 'History',
          subjectId: input.requestId,
          originalKey: `gate:create:${input.requestId}`,
          requestId: input.requestId,
          committedState: 'Pending',
          committedAt: now,
          load: (readTx) => ({
            versionEvidence: {
              kind: 'initial',
              existingRowPresent: selectGateRow(readTx, input.requestId) !== undefined,
            },
            liveAuthority: hasLiveWorkspaceMemberAuthority(
              readTx,
              input.workspaceId,
              input.responsibleUserId
            ),
          }),
          apply: (tx) => {
            tx.run(
              `INSERT INTO pending_requests (
                 request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                 kind, requester_kind, agent_id, launch_id, responsible_user_id,
                 state, resolution, ending, approval_kind, title, description,
                 questions_json, authorization_context_json, governed_intent_json, tool_name,
                 claim, delivery, created_at, updated_at, schema_version
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'unclaimed', 'undelivered', ?, ?, 1)`,
              input.requestId,
              input.workspaceId,
              input.threadId,
              input.raisingTurnId,
              input.requestItemId,
              input.kind,
              input.requesterKind,
              input.agentId ?? null,
              input.launchId ?? null,
              input.responsibleUserId,
              input.approval?.kind ?? null,
              input.approval?.title ?? null,
              input.approval?.description ?? null,
              input.questions ? JSON.stringify(input.questions) : null,
              authContextJson,
              input.governedIntent ? JSON.stringify(input.governedIntent) : null,
              input.toolName ?? null,
              now,
              now
            );

            // Bound effect 1 (A-PRT-55, T4): append request Item in the same transaction.
            appendControlItemInTx(tx, {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turnId: input.raisingTurnId,
              itemId: input.requestItemId,
              type: input.kind === 'approval' ? 'approval-request' : 'user-input-request',
              actorId: input.responsibleUserId,
              requestId: input.requestId,
              content: {
                gateRequestId: input.requestId,
                kind: input.kind,
                expiresAt,
                ...(input.approval
                  ? {
                      approvalKind: input.approval.kind,
                      title: input.approval.title,
                      description: input.approval.description,
                    }
                  : {}),
                ...(input.questions ? { questions: input.questions } : {}),
              },
              now,
            });

            // Bound effect 2 (T4): transition blocking parent Turn Running -> Waiting in the same transaction.
            if (blocking) {
              runLifecycleTransition(tx, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T4',
                subjectId: turn.id,
                originalKey: `turn:T4:${input.raisingTurnId}:${input.requestId}`,
                requestId: input.requestId,
                nextState: 'Waiting',
                committedAt: now,
                load: () => ({
                  row: turn,
                  currentState: turn.status,
                  versionEvidence: {
                    kind: 'revision',
                    expected: input.expectedTurnRevision,
                    actual: turn.revision,
                  },
                }),
                authorize: () => true,
                apply: (writeTx, turnRow) => {
                  const updatedTurn = writeTx.run(
                    `UPDATE control_turns
                     SET status = 'Waiting',
                         revision = revision + 1,
                         record_json = json_set(record_json, '$.waitingGateId', ?, '$.updatedAt', ?)
                     WHERE id = ? AND status = 'Running' AND revision = ?`,
                    input.requestId,
                    now,
                    turnRow.id,
                    turnRow.revision
                  ).changes;
                  if (updatedTurn !== 1) {
                    throw new StorageOperationRefusalError('pending_request_conflict', {
                      owner: 'History',
                      check: 'parent-turn-update',
                      stage: 'apply',
                    });
                  }
                  return {
                    output: { turnId: turnRow.id, nextRevision: turnRow.revision + 1 },
                    changedRows: updatedTurn,
                  };
                },
                intent: (_row, res) => ({
                  turnId: res.turnId,
                  waitingGateId: input.requestId,
                  revision: res.nextRevision,
                }),
              });
            }

            const inserted = selectGateRow(tx, input.requestId);
            if (!inserted) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'inserted-gate',
                stage: 'apply',
              });
            }
            return rowToGateRecord(inserted);
          },
          intent: (record) => ({
            requestId: record.requestId,
            workspaceId: record.workspaceId,
            threadId: record.threadId,
            raisingTurnId: record.raisingTurnId,
            kind: record.kind,
            expiresAt,
            generation: ctx.generation,
          }),
          audit: (tx, record) => {
            writeGateAuditInTx(tx, {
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
          },
        });
        return output;
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  respond: {
    kind: 'write',
    op: 'gate.respond',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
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
      return payload as RespondGateInput;
    },
    bindSubject: (input: RespondGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: RespondGateInput): StorageAuthorityDecision<GateWriteGrant> =>
      authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.approvalRequestId,
        input.actorId,
        input.actorAuthority
      ),
    validateOutput: validateGateRecordOutput,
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
        semanticInput: {
          approvalRequestId: input.approvalRequestId,
          decision: input.decision,
          threadId: input.threadId,
          turnId: input.turnId,
          workspaceId: input.workspaceId,
        },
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
          return { allowed: false, refusal: 'workspace_access_denied' };
        }
        if (!authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority)) {
          return { allowed: false, refusal: 'workspace_access_denied' };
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
      projectReplay: (readTx, input: RespondGateInput, receipt): GateRecord => {
        const row = selectGateRow(readTx, input.approvalRequestId);
        if (
          !row ||
          row.kind !== 'approval' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId ||
          row.raising_turn_id !== input.turnId
        ) {
          throw new StorageOperationRefusalError('workspace_access_denied', {
            owner: 'History',
            check: 'replay-row',
            stage: 'replay',
          });
        }
        if (
          row.state !== 'resolved' ||
          (row.resolution !== 'granted' && row.resolution !== 'denied')
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'replay-state',
            stage: 'replay',
          });
        }
        const canonicalRowHash = sha256CanonicalJson({
          approvalRequestId: row.request_id,
          decision: row.resolution,
          threadId: row.thread_id,
          turnId: row.raising_turn_id,
          workspaceId: row.workspace_id,
        });
        if (canonicalRowHash !== receipt.inputHash) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'replay-hash',
            stage: 'replay',
          });
        }
        return rowToGateRecord(row);
      },
      checkPriorEffectOnMiss: (readTx, input: RespondGateInput, expiredReceipt) => {
        checkPriorGateEffectOnReceiptMiss(
          readTx,
          input.approvalRequestId,
          input.requestId,
          expiredReceipt
        );
      },
    },
    handler: (ctx, input: RespondGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const edgeId = input.decision === 'granted' ? 'G_1' : 'G_2';
      const nextState = input.decision === 'granted' ? 'Approved' : 'Denied';
      try {
        const { output } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId,
          subjectId: input.approvalRequestId,
          originalKey: `gate:${edgeId}:${input.approvalRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState,
          committedAt: now,
          load: (readTx) => {
            const row = selectGateRow(readTx, input.approvalRequestId);
            if (!row) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'gate-present',
                stage: 'load',
              });
            }
            if (row.kind !== 'approval') {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-kind',
                stage: 'load',
              });
            }
            if (
              row.workspace_id !== input.workspaceId ||
              row.thread_id !== input.threadId ||
              row.raising_turn_id !== input.turnId
            ) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            if (row.state === 'pending') {
              assertGateNotExpired(row, now);
            }
            return {
              row,
              currentState: gateLifecycleState(row),
              versionEvidence: {
                kind: 'generation',
                expected: input.expectedUpdatedAt,
                actual: row.updated_at,
              },
            };
          },
          authorize: (readTx, row) =>
            authorizeGateDecider(readTx, row, input.actorId, input.actorAuthority),
          apply: (tx, row) => {
            const { turn } = loadLiveParentTurn(
              tx,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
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
            const claim: GateRecord['claim'] =
              input.decision === 'granted' ? 'claimed' : 'finished';
            const disposition: GateRecord['disposition'] =
              input.decision === 'granted' ? null : 'denied-not-executed';
            const dispositionReason = input.decision === 'granted' ? null : 'approval-denied';

            const changes = tx.run(
              `UPDATE pending_requests
               SET state = 'resolved',
                   resolution = ?,
                   deciding_actor_kind = 'user',
                   deciding_actor_id = ?,
                   deciding_actor_context_json = ?,
                   decided_at = ?,
                   claim = ?,
                   disposition = ?,
                   disposition_reason = ?,
                   updated_at = ?
               WHERE request_id = ? AND state = 'pending' AND updated_at = ?`,
              input.decision,
              input.actorId,
              JSON.stringify(input.actorAuthority),
              now,
              claim,
              disposition,
              dispositionReason,
              now,
              row.request_id,
              row.updated_at
            ).changes;
            if (changes !== 1) {
              throw new StorageOperationRefusalError('pending_request_conflict', {
                owner: 'History',
                check: 'gate-update',
                stage: 'apply',
              });
            }

            appendControlItemInTx(tx, {
              workspaceId: row.workspace_id,
              threadId: row.thread_id,
              turnId: row.raising_turn_id,
              itemId: allocateEntityId('it'),
              type: 'approval-decision',
              actorId: input.actorId,
              requestId: input.requestId,
              content: {
                gateRequestId: row.request_id,
                decision: input.decision,
                claim,
                disposition,
                decidingActorId: input.actorId,
                policyVersionId: input.actorAuthority.policyVersionId,
              },
              now,
            });

            if (turn.status === 'Waiting' && countRemainingPendingGatesOnTurn(tx, turn.id) === 0) {
              runLifecycleTransition(tx, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T5',
                subjectId: turn.id,
                originalKey: `turn:T5:${turn.id}:${input.requestId}`,
                requestId: input.requestId,
                nextState: 'Queued',
                committedAt: now,
                load: () => ({
                  row: turn,
                  currentState: turn.status,
                  versionEvidence: {
                    kind: 'revision',
                    expected: input.expectedTurnRevision,
                    actual: turn.revision,
                  },
                }),
                authorize: () => true,
                apply: (writeTx, turnRow) => {
                  const updatedTurn = writeTx.run(
                    `UPDATE control_turns
                     SET status = 'Queued',
                         revision = revision + 1,
                         record_json = json_set(
                           json_remove(record_json, '$.waitingGateId'),
                           '$.lastGateDecision', ?,
                           '$.updatedAt', ?
                         )
                     WHERE id = ? AND status = 'Waiting' AND revision = ?`,
                    input.decision,
                    now,
                    turnRow.id,
                    turnRow.revision
                  ).changes;
                  if (updatedTurn !== 1) {
                    throw new StorageOperationRefusalError('pending_request_conflict', {
                      owner: 'History',
                      check: 'parent-turn-update',
                      stage: 'apply',
                    });
                  }
                  return {
                    output: { turnId: turnRow.id, nextRevision: turnRow.revision + 1 },
                    changedRows: updatedTurn,
                  };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  decision: input.decision,
                  revision: res.nextRevision,
                }),
              });
            }

            const updated = selectGateRow(tx, row.request_id);
            if (!updated) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'updated-gate',
                stage: 'apply',
              });
            }
            return { output: rowToGateRecord(updated), changedRows: changes };
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            decision: input.decision,
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            claim: record.claim,
            disposition: record.disposition,
            generation: ctx.generation,
          }),
          audit: (tx, _row, record) => {
            writeGateAuditInTx(tx, {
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
          },
        });
        return output;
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
    validateInput: (payload: unknown): AnswerGateInput => {
      const obj = assertObjectRecord(payload, 'AnswerGateInput');
      assertNonEmptyString(obj.userInputRequestId, 'userInputRequestId');
      assertNonEmptyString(obj.workspaceId, 'workspaceId');
      assertNonEmptyString(obj.threadId, 'threadId');
      assertNonEmptyString(obj.actorId, 'actorId');
      assertNonEmptyString(obj.requestId, 'requestId');
      assertNonEmptyString(obj.expectedUpdatedAt, 'expectedUpdatedAt');
      assertActorAuthority(obj.actorAuthority);
      assertObjectRecord(obj.answers, 'answers');
      if (!Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'expected-generation',
          stage: 'validate',
        });
      }
      return payload as AnswerGateInput;
    },
    bindSubject: (input: AnswerGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: AnswerGateInput): StorageAuthorityDecision<GateWriteGrant> =>
      authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.userInputRequestId,
        input.actorId,
        input.actorAuthority
      ),
    validateOutput: validateGateRecordOutput,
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
        semanticInput: {
          answers: input.answers,
          threadId: input.threadId,
          userInputRequestId: input.userInputRequestId,
          workspaceId: input.workspaceId,
        },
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
          return { allowed: false, refusal: 'workspace_access_denied' };
        }
        if (!authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority)) {
          return { allowed: false, refusal: 'workspace_access_denied' };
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
      projectReplay: (readTx, input: AnswerGateInput): GateRecord => {
        const row = selectGateRow(readTx, input.userInputRequestId);
        if (
          !row ||
          row.kind !== 'user-input' ||
          row.workspace_id !== input.workspaceId ||
          row.thread_id !== input.threadId
        ) {
          throw new StorageOperationRefusalError('workspace_access_denied', {
            owner: 'History',
            check: 'replay-row',
            stage: 'replay',
          });
        }
        if (row.state === 'pending') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'replay-state',
            stage: 'replay',
          });
        }
        return rowToGateRecord(row);
      },
      checkPriorEffectOnMiss: (readTx, input: AnswerGateInput, expiredReceipt) => {
        checkPriorGateEffectOnReceiptMiss(
          readTx,
          input.userInputRequestId,
          input.requestId,
          expiredReceipt
        );
      },
    },
    handler: (ctx, input: AnswerGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_1',
          subjectId: input.userInputRequestId,
          originalKey: `gate:G_1:${input.userInputRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState: 'Approved',
          committedAt: now,
          load: (readTx) => {
            const row = selectGateRow(readTx, input.userInputRequestId);
            if (!row) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'gate-present',
                stage: 'load',
              });
            }
            if (row.kind !== 'user-input') {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-kind',
                stage: 'load',
              });
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            if (row.state === 'pending') {
              assertGateNotExpired(row, now);
            }
            return {
              row,
              currentState: gateLifecycleState(row),
              versionEvidence: {
                kind: 'generation',
                expected: input.expectedUpdatedAt,
                actual: row.updated_at,
              },
            };
          },
          authorize: (readTx, row) =>
            authorizeGateDecider(readTx, row, input.actorId, input.actorAuthority),
          apply: (tx, row) => {
            const { turn } = loadLiveParentTurn(
              tx,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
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
            const changes = tx.run(
              `UPDATE pending_requests
               SET state = 'resolved',
                   resolution = 'answered',
                   deciding_actor_kind = 'user',
                   deciding_actor_id = ?,
                   deciding_actor_context_json = ?,
                   decided_at = ?,
                   answer_map_json = ?,
                   claim = 'finished',
                   updated_at = ?
               WHERE request_id = ? AND state = 'pending' AND updated_at = ?`,
              input.actorId,
              JSON.stringify(input.actorAuthority),
              now,
              JSON.stringify(input.answers),
              now,
              row.request_id,
              row.updated_at
            ).changes;
            if (changes !== 1) {
              throw new StorageOperationRefusalError('pending_request_conflict', {
                owner: 'History',
                check: 'gate-update',
                stage: 'apply',
              });
            }

            appendControlItemInTx(tx, {
              workspaceId: row.workspace_id,
              threadId: row.thread_id,
              turnId: row.raising_turn_id,
              itemId: allocateEntityId('it'),
              type: 'user-input-answer',
              actorId: input.actorId,
              requestId: input.requestId,
              content: {
                gateRequestId: row.request_id,
                answers: input.answers,
                decidingActorId: input.actorId,
                policyVersionId: input.actorAuthority.policyVersionId,
              },
              now,
            });

            if (turn.status === 'Waiting' && countRemainingPendingGatesOnTurn(tx, turn.id) === 0) {
              runLifecycleTransition(tx, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T5',
                subjectId: turn.id,
                originalKey: `turn:T5:${turn.id}:${input.requestId}`,
                requestId: input.requestId,
                nextState: 'Queued',
                committedAt: now,
                load: () => ({
                  row: turn,
                  currentState: turn.status,
                  versionEvidence: {
                    kind: 'revision',
                    expected: input.expectedTurnRevision,
                    actual: turn.revision,
                  },
                }),
                authorize: () => true,
                apply: (writeTx, turnRow) => {
                  const updatedTurn = writeTx.run(
                    `UPDATE control_turns
                     SET status = 'Queued',
                         revision = revision + 1,
                         record_json = json_set(
                           json_remove(record_json, '$.waitingGateId'),
                           '$.lastGateDecision', 'answered',
                           '$.updatedAt', ?
                         )
                     WHERE id = ? AND status = 'Waiting' AND revision = ?`,
                    now,
                    turnRow.id,
                    turnRow.revision
                  ).changes;
                  if (updatedTurn !== 1) {
                    throw new StorageOperationRefusalError('pending_request_conflict', {
                      owner: 'History',
                      check: 'parent-turn-update',
                      stage: 'apply',
                    });
                  }
                  return {
                    output: { turnId: turnRow.id, nextRevision: turnRow.revision + 1 },
                    changedRows: updatedTurn,
                  };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  decision: 'answered',
                  revision: res.nextRevision,
                }),
              });
            }

            return {
              output: rowToGateRecord(selectGateRow(tx, row.request_id)!),
              changedRows: changes,
            };
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            answeredKeys: Object.keys(input.answers).sort(),
            generation: ctx.generation,
          }),
          audit: (tx, _row, record) => {
            writeGateAuditInTx(tx, {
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
          },
        });
        return output;
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  withdraw: {
    kind: 'write',
    op: 'gate.withdraw',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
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
      return payload as WithdrawGateInput;
    },
    bindSubject: (input: WithdrawGateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: WithdrawGateInput): StorageAuthorityDecision<GateWriteGrant> =>
      authorizeGateDecisionRequest(
        ctx,
        input.workspaceId,
        input.pendingRequestId,
        input.actorId,
        input.actorAuthority
      ),
    validateOutput: validateGateRecordOutput,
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
        semanticInput: {
          pendingRequestId: input.pendingRequestId,
          threadId: input.threadId,
          workspaceId: input.workspaceId,
        },
        responseKind: 'pending_request',
        responseId: input.pendingRequestId,
      }),
      authorizeReplay: (
        ctx,
        input: WithdrawGateInput
      ): StorageAuthorityDecision<GateWriteGrant> => {
        const row = selectGateRow(ctx.tx, input.pendingRequestId);
        if (!row || row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
          return { allowed: false, refusal: 'workspace_access_denied' };
        }
        if (!authorizeGateDecider(ctx.tx, row, input.actorId, input.actorAuthority)) {
          return { allowed: false, refusal: 'workspace_access_denied' };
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
      projectReplay: (readTx, input: WithdrawGateInput): GateRecord => {
        const row = selectGateRow(readTx, input.pendingRequestId);
        if (!row || row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
          throw new StorageOperationRefusalError('workspace_access_denied', {
            owner: 'History',
            check: 'replay-row',
            stage: 'replay',
          });
        }
        if (row.state === 'pending') {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'History',
            check: 'replay-state',
            stage: 'replay',
          });
        }
        return rowToGateRecord(row);
      },
      checkPriorEffectOnMiss: (readTx, input: WithdrawGateInput, expiredReceipt) => {
        checkPriorGateEffectOnReceiptMiss(
          readTx,
          input.pendingRequestId,
          input.requestId,
          expiredReceipt
        );
      },
    },
    handler: (ctx, input: WithdrawGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          subjectId: input.pendingRequestId,
          originalKey: `gate:G_2:${input.pendingRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState: 'Denied',
          committedAt: now,
          load: (readTx) => {
            const row = selectGateRow(readTx, input.pendingRequestId);
            if (!row) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'gate-present',
                stage: 'load',
              });
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            if (row.state === 'pending') {
              assertGateNotExpired(row, now);
            }
            return {
              row,
              currentState: gateLifecycleState(row),
              versionEvidence: {
                kind: 'generation',
                expected: input.expectedUpdatedAt,
                actual: row.updated_at,
              },
            };
          },
          authorize: (readTx, row) =>
            authorizeGateDecider(readTx, row, input.actorId, input.actorAuthority),
          apply: (tx, row) => {
            const { turn } = loadLiveParentTurn(
              tx,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new StorageOperationRefusalError('pending_request_parent_invalid', {
                owner: 'History',
                check: 'parent-turn-status',
                stage: 'apply',
              });
            }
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
            const resolution = row.kind === 'approval' ? 'denied' : null;
            const disposition = row.kind === 'approval' ? 'denied-not-executed' : null;
            const dispositionReason = row.kind === 'approval' ? 'withdrawn' : null;
            const changes = tx.run(
              `UPDATE pending_requests
               SET state = 'ended',
                   resolution = ?,
                   ending = 'withdrawn',
                   ending_actor_kind = 'user',
                   ending_actor_id = ?,
                   ended_at = ?,
                   claim = 'finished',
                   disposition = ?,
                   disposition_reason = ?,
                   updated_at = ?
               WHERE request_id = ? AND state = 'pending' AND updated_at = ?`,
              resolution,
              input.actorId,
              now,
              disposition,
              dispositionReason,
              now,
              row.request_id,
              row.updated_at
            ).changes;
            if (changes !== 1) {
              throw new StorageOperationRefusalError('pending_request_conflict', {
                owner: 'History',
                check: 'gate-update',
                stage: 'apply',
              });
            }

            appendControlItemInTx(tx, {
              workspaceId: row.workspace_id,
              threadId: row.thread_id,
              turnId: row.raising_turn_id,
              itemId: allocateEntityId('it'),
              type: 'pending-request-withdrawn',
              actorId: input.actorId,
              requestId: input.requestId,
              content: {
                gateRequestId: row.request_id,
                ending: 'withdrawn',
                disposition,
                endingActorId: input.actorId,
                policyVersionId: input.actorAuthority.policyVersionId,
              },
              now,
            });

            if (turn.status === 'Waiting') {
              runLifecycleTransition(tx, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T7',
                subjectId: turn.id,
                originalKey: `turn:T7:${turn.id}:${input.requestId}`,
                requestId: input.requestId,
                nextState: 'Cancelled',
                committedAt: now,
                load: () => ({
                  row: turn,
                  currentState: turn.status,
                  versionEvidence: {
                    kind: 'revision',
                    expected: input.expectedTurnRevision,
                    actual: turn.revision,
                  },
                }),
                authorize: () => true,
                apply: (writeTx, turnRow) => {
                  const updatedTurn = writeTx.run(
                    `UPDATE control_turns
                     SET status = 'Cancelled',
                         revision = revision + 1,
                         record_json = json_set(
                           json_remove(record_json, '$.waitingGateId'),
                           '$.terminalReason', 'gate_withdrawn',
                           '$.completedAt', ?,
                           '$.updatedAt', ?
                         )
                     WHERE id = ? AND status = 'Waiting' AND revision = ?`,
                    now,
                    now,
                    turnRow.id,
                    turnRow.revision
                  ).changes;
                  if (updatedTurn !== 1) {
                    throw new StorageOperationRefusalError('pending_request_conflict', {
                      owner: 'History',
                      check: 'parent-turn-update',
                      stage: 'apply',
                    });
                  }
                  return {
                    output: { turnId: turnRow.id, nextRevision: turnRow.revision + 1 },
                    changedRows: updatedTurn,
                  };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  terminalReason: 'gate_withdrawn',
                  revision: res.nextRevision,
                }),
              });
            }

            return {
              output: rowToGateRecord(selectGateRow(tx, row.request_id)!),
              changedRows: changes,
            };
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            ending: 'withdrawn',
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            generation: ctx.generation,
          }),
          audit: (tx, _row, record) => {
            writeGateAuditInTx(tx, {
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
          },
        });
        return output;
      } catch (error) {
        mapGateLifecycleError(error);
      }
    },
  },

  expire: {
    kind: 'write',
    op: 'gate.expire',
    families: ['workspace'],
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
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
        return { allowed: false, refusal: 'workspace_access_denied' };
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
    receipt: { mode: 'none' },
    handler: (ctx, input: ExpireGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.tx, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          subjectId: input.pendingRequestId,
          originalKey: `gate:G_2:expire:${input.pendingRequestId}`,
          requestId: input.pendingRequestId,
          nextState: 'Denied',
          committedAt: now,
          load: (readTx) => {
            const row = selectGateRow(readTx, input.pendingRequestId);
            if (!row) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: 'History',
                check: 'gate-present',
                stage: 'load',
              });
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new StorageOperationRefusalError('invalid_request', {
                owner: 'History',
                check: 'gate-scope',
                stage: 'load',
              });
            }
            const nowMs = parseIsoMs(now);
            const expiresAtMs = parseIsoMs(
              parseAuthorizationContext(row.authorization_context_json).expiresAt
            );
            if (nowMs === null || expiresAtMs === null || nowMs < expiresAtMs) {
              throw new StorageOperationRefusalError('pending_request_not_expired', {
                owner: 'History',
                check: 'gate-not-expired',
                stage: 'load',
              });
            }
            return {
              row,
              currentState: gateLifecycleState(row),
              versionEvidence: {
                kind: 'generation',
                expected: input.expectedUpdatedAt,
                actual: row.updated_at,
              },
            };
          },
          authorize: () => true,
          apply: (tx, row) => {
            const { turn } = loadLiveParentTurn(
              tx,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            const resolution = row.kind === 'approval' ? 'denied' : null;
            const disposition = row.kind === 'approval' ? 'denied-not-executed' : null;
            const changes = tx.run(
              `UPDATE pending_requests
               SET state = 'ended',
                   resolution = ?,
                   ending = 'invalidated',
                   invalidating_event = 'expired',
                   ending_actor_kind = 'system',
                   ending_actor_id = 'system:expiry-sweep',
                   ended_at = ?,
                   claim = 'finished',
                   disposition = ?,
                   disposition_reason = 'expired',
                   updated_at = ?
               WHERE request_id = ? AND state = 'pending' AND updated_at = ?`,
              resolution,
              now,
              disposition,
              now,
              row.request_id,
              row.updated_at
            ).changes;
            if (changes !== 1) {
              throw new StorageOperationRefusalError('pending_request_conflict', {
                owner: 'History',
                check: 'gate-update',
                stage: 'apply',
              });
            }

            appendControlItemInTx(tx, {
              workspaceId: row.workspace_id,
              threadId: row.thread_id,
              turnId: row.raising_turn_id,
              itemId: allocateEntityId('it'),
              type: 'pending-request-expired',
              actorId: 'system:expiry-sweep',
              requestId: row.request_id,
              content: {
                gateRequestId: row.request_id,
                ending: 'invalidated',
                reason: 'expired',
                disposition,
              },
              now,
            });

            if (turn.status === 'Waiting') {
              runLifecycleTransition(tx, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T6',
                subjectId: turn.id,
                originalKey: `turn:T6:${turn.id}:${row.request_id}`,
                requestId: row.request_id,
                nextState: 'Failed',
                committedAt: now,
                load: () => ({
                  row: turn,
                  currentState: turn.status,
                  versionEvidence: {
                    kind: 'revision',
                    expected: input.expectedTurnRevision,
                    actual: turn.revision,
                  },
                }),
                authorize: () => true,
                apply: (writeTx, turnRow) => {
                  const updatedTurn = writeTx.run(
                    `UPDATE control_turns
                     SET status = 'Failed',
                         revision = revision + 1,
                         record_json = json_set(
                           json_remove(record_json, '$.waitingGateId'),
                           '$.failureKind', 'timeout',
                           '$.completedAt', ?,
                           '$.updatedAt', ?
                         )
                     WHERE id = ? AND status = 'Waiting' AND revision = ?`,
                    now,
                    now,
                    turnRow.id,
                    turnRow.revision
                  ).changes;
                  if (updatedTurn !== 1) {
                    throw new StorageOperationRefusalError('pending_request_conflict', {
                      owner: 'History',
                      check: 'parent-turn-update',
                      stage: 'apply',
                    });
                  }
                  return {
                    output: { turnId: turnRow.id, nextRevision: turnRow.revision + 1 },
                    changedRows: updatedTurn,
                  };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  failureKind: 'timeout',
                  revision: res.nextRevision,
                }),
              });
            }

            return {
              output: rowToGateRecord(selectGateRow(tx, row.request_id)!),
              changedRows: changes,
            };
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            ending: 'invalidated',
            reason: 'expired',
            generation: ctx.generation,
          }),
          audit: (tx, _row, record) => {
            writeGateAuditInTx(tx, {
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
          },
        });
        return output;
      } catch (error) {
        mapGateLifecycleError(error);
      }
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
      return projectGateRecordForCaller(row, grant);
    },
  },

  list: {
    kind: 'read',
    op: 'gate.list',
    families: ['workspace'],
    validateInput: (payload: unknown): ListGatesInput => {
      const obj = assertObjectRecord(payload, 'gate.list');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      const threadId =
        obj.threadId === undefined ? undefined : assertNonEmptyString(obj.threadId, 'threadId');
      const caller = assertReadCaller(obj.caller);
      return { workspaceId, threadId, caller };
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
      const rows = input.threadId
        ? ctx.tx.all<RawGateRow>(
            `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
             WHERE workspace_id = ? AND thread_id = ?
             ORDER BY created_at ASC, request_id ASC`,
            input.workspaceId,
            input.threadId
          )
        : ctx.tx.all<RawGateRow>(
            `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
             WHERE workspace_id = ?
             ORDER BY created_at ASC, request_id ASC`,
            input.workspaceId
          );
      const visible: GateRecord[] = [];
      for (const row of rows) {
        if (!isThreadVisibleToCaller(ctx.tx, row.workspace_id, row.thread_id, grant)) continue;
        visible.push(projectGateRecordForCaller(row, grant));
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
        throw new StorageOperationRefusalError('workspace_access_denied', {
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

  readTurn: {
    kind: 'read',
    op: 'gate.read-turn',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadGateTurnInput => {
      const obj = assertObjectRecord(payload, 'gate.read-turn');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        caller: assertReadCaller(obj.caller),
      };
    },
    bindSubject: (input: ReadGateTurnInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: ReadGateTurnInput): StorageAuthorityDecision<GateReadGrant> =>
      authorizeWorkspaceReadCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown, grant: GateReadGrant): GateParentTurnView | null => {
      if (value === null) return null;
      const obj = assertObjectRecord(value, 'GateParentTurnView');
      if (obj.workspaceId !== grant.workspaceId) {
        throw new StorageOperationRefusalError('workspace_access_denied', {
          owner: 'History',
          check: 'turn-workspace',
          stage: 'project',
        });
      }
      return value as GateParentTurnView;
    },
    handler: (ctx, input: ReadGateTurnInput, grant: GateReadGrant): GateParentTurnView | null => {
      if (!isThreadVisibleToCaller(ctx.tx, input.workspaceId, input.threadId, grant)) return null;
      const thread = ctx.tx.get<RawThreadRow>(
        `SELECT id, workspace_id, status, revision
         FROM control_threads WHERE id = ? AND workspace_id = ?`,
        input.threadId,
        input.workspaceId
      );
      if (!thread) return null;
      const turn = ctx.tx.get<RawTurnRow>(
        `SELECT id, thread_id, status, revision, record_json
         FROM control_turns WHERE id = ? AND thread_id = ?`,
        input.turnId,
        input.threadId
      );
      if (!turn) return null;
      const itemRows = ctx.tx.all<{
        id: string;
        sequence: number;
        revision: number;
        content_json: string;
      }>(
        `SELECT id, sequence, revision, content_json
         FROM control_product_entries
         WHERE kind = 'item' AND turn_id = ? AND is_current = 1
         ORDER BY sequence ASC`,
        input.turnId
      );
      return {
        turnId: turn.id,
        threadId: turn.thread_id,
        workspaceId: thread.workspace_id,
        status: turn.status,
        revision: turn.revision,
        record: JSON.parse(turn.record_json) as Readonly<Record<string, unknown>>,
        items: itemRows.map((item) => {
          const content = JSON.parse(item.content_json) as Readonly<Record<string, unknown>>;
          return {
            id: item.id,
            sequence: item.sequence,
            revision: item.revision,
            type: typeof content.type === 'string' ? content.type : null,
            content,
          };
        }),
      };
    },
  },
});

/** Sealed operation tokens exported through History port P190. */
export const gateStorageOps = gateStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Builds the canonical generation-bound `StorageDbTarget` for one Workspace SQLite database file. */
export function workspaceStorageTarget(
  workspaceId: string,
  dbPath: string,
  generation: number
): StorageDbTarget<'workspace'> {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'Workspace storage target requires a valid positive generation.',
      400
    );
  }
  return {
    dbKey: `workspace:${workspaceId}`,
    dbPath,
    scope: 'workspace',
    generation,
  };
}

function workspaceIdFromTarget(target: StorageDbTarget<'workspace'>): string {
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

/** Withdraws a pending Gate (`G_2` Denied / ended) + cancels Waiting Turn (`T7`) atomically off-Main. */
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

/** Expires an overdue Pending Gate (`G_2`) + fails Waiting Turn (`T6`) atomically off-Main. */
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

/** Lists caller-authorized Gate projections for a Workspace (optionally filtered to one Thread) off the Main loop (A2). */
export async function listGates(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  workspaceId: string,
  caller: GateReadCaller,
  threadId?: string
): Promise<GateRecord[]> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.list, {
    workspaceId,
    threadId,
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

/** Reads a caller-authorized Gate parent Turn and its current Items off the Main loop through History (A2). */
export async function readGateParentTurn(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly caller: GateReadCaller;
  }
): Promise<GateParentTurnView | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.readTurn, input);
}
