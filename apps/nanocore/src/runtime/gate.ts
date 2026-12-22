import {
  type ApprovalRequest,
  ApprovalRequestSchema,
  allocateEntityId,
  LifecycleGateError,
  type PendingRequestOutcome,
  PendingRequestOutcomeSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageWriteIdempotency,
} from '../storage/core-write-operation-table.js';
import { runLifecycleTransition, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { PendingRequestCommandError } from './pending-request-error.js';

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

function selectGateRow(sqlite: Database.Database, requestId: string): RawGateRow | undefined {
  return sqlite
    .prepare(`SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`)
    .get(requestId) as RawGateRow | undefined;
}

function assertSelectedGeneration(actualGeneration: number, expectedGeneration: number): void {
  if (
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 1 ||
    actualGeneration !== expectedGeneration
  ) {
    throw new PendingRequestCommandError(
      'pending_request_conflict',
      `Workspace generation mismatch: expected ${expectedGeneration}, found ${actualGeneration}.`,
      409
    );
  }
}

function loadLiveParentTurn(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string,
  turnId: string
): { readonly thread: RawThreadRow; readonly turn: RawTurnRow } {
  const thread = sqlite
    .prepare(
      `SELECT id, workspace_id, status, revision
       FROM control_threads
       WHERE id = ? AND workspace_id = ?`
    )
    .get(threadId, workspaceId) as RawThreadRow | undefined;
  if (!thread || thread.status !== 'active') {
    throw new PendingRequestCommandError(
      'pending_request_parent_invalid',
      'Bound parent Thread is missing or not active.',
      409
    );
  }
  const turn = sqlite
    .prepare(
      `SELECT id, thread_id, status, revision, record_json
       FROM control_turns
       WHERE id = ? AND thread_id = ?`
    )
    .get(turnId, threadId) as RawTurnRow | undefined;
  if (!turn) {
    throw new PendingRequestCommandError(
      'pending_request_parent_invalid',
      'Bound parent Turn is missing.',
      409
    );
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
    throw new PendingRequestCommandError('invalid_request', 'Invalid current timestamp.', 400);
  }
  let targetMs =
    requestedExpiresAt !== undefined ? parseIsoMs(requestedExpiresAt) : nowMs + DEFAULT_GATE_TTL_MS;
  if (targetMs === null || targetMs <= nowMs) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'Gate expiresAt must be a valid timestamp strictly in the future.',
      400
    );
  }
  try {
    const turnRecord = JSON.parse(turnRecordJson) as Record<string, unknown>;
    const turnDeadlineMs =
      typeof turnRecord.deadlineAt === 'string' ? parseIsoMs(turnRecord.deadlineAt) : null;
    if (turnDeadlineMs !== null) {
      if (turnDeadlineMs <= nowMs) {
        throw new PendingRequestCommandError(
          'pending_request_expired',
          'Parent Turn deadline has already expired.',
          409
        );
      }
      targetMs = Math.min(targetMs, turnDeadlineMs);
    }
  } catch (error) {
    if (error instanceof PendingRequestCommandError) throw error;
  }
  return new Date(targetMs).toISOString();
}

function assertGateNotExpired(row: RawGateRow, nowIso: string): void {
  const nowMs = parseIsoMs(nowIso);
  const expiresAtMs = parseIsoMs(
    parseAuthorizationContext(row.authorization_context_json).expiresAt
  );
  if (nowMs === null || expiresAtMs === null || nowMs >= expiresAtMs) {
    throw new PendingRequestCommandError(
      'pending_request_expired',
      'The pending request has expired.',
      409
    );
  }
}

/**
 * Checks live Workspace membership in `workspace_members` inside the deciding transaction.
 */
function hasLiveWorkspaceMemberAuthority(
  sqlite: Database.Database,
  workspaceId: string,
  actorId: string
): boolean {
  const hasTable =
    sqlite
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_members'`)
      .get() !== undefined;
  if (!hasTable) return false;
  const row = sqlite
    .prepare(
      `SELECT 1 FROM workspace_members
       WHERE workspace_id = ? AND user_id = ? AND status = 'active'
       LIMIT 1`
    )
    .get(workspaceId, actorId);
  return row !== undefined;
}

/**
 * Enforces real deciding authority inside the SQLite transaction (A-PRT-54/61, A-POL-65, G_1/G_2):
 * - Policy must currently permit `approval.respond` (with a valid policyVersionId), AND
 * - Actor must be EITHER:
 *   (a) the responsible user with an active row in `workspace_members`, OR
 *   (b) a verified current deployment administrator.
 *
 * Active ordinary members who are neither responsible nor administrators are refused fail-closed.
 */
function authorizeGateDecider(
  sqlite: Database.Database,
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
    return hasLiveWorkspaceMemberAuthority(sqlite, row.workspace_id, actorId);
  }
  return authority.isDeploymentAdministrator === true;
}

function appendControlItemInTx(
  sqlite: Database.Database,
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
  const seqRow = sqlite
    .prepare(
      `SELECT COALESCE(MAX(sequence), 0) AS maxSeq
       FROM control_product_entries
       WHERE kind = 'item' AND turn_id = ?`
    )
    .get(input.turnId) as { maxSeq: number };
  const sequence = seqRow.maxSeq + 1;
  sqlite
    .prepare(
      `INSERT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, schema_version,
         content_json, identity_json, read_metadata_json
       ) VALUES ('item', ?, ?, ?, 1, 1, ?, ?, ?)`
    )
    .run(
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
}

function countRemainingPendingGatesOnTurn(sqlite: Database.Database, turnId: string): number {
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS count
       FROM pending_requests
       WHERE raising_turn_id = ? AND state = 'pending'`
    )
    .get(turnId) as { count: number };
  return row.count;
}

function writeGateAuditInTx(
  sqlite: Database.Database,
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
    sqlite
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'`)
      .get() !== undefined;
  if (!hasAudit) return;
  sqlite
    .prepare(
      `INSERT INTO audit_events (
         schema_version, audit_event_id, workspace_id, thread_id, turn_id, item_id,
         request_id, actor_json, category, action, resource, outcome, severity,
         summary, created_at, occurred_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 'approval', ?, ?, ?, 'info', ?, ?, ?)`
    )
    .run(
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
      throw new PendingRequestCommandError('workspace_access_denied', error.message, 403, {
        cause: error,
      });
    }
    if (error.code === 'terminal_state_immutable' || error.code === 'state_mismatch') {
      throw new PendingRequestCommandError('pending_request_already_decided', error.message, 409, {
        cause: error,
      });
    }
    if (error.code === 'revision_conflict' || error.code === 'generation_conflict') {
      throw new PendingRequestCommandError('pending_request_conflict', error.message, 409, {
        cause: error,
      });
    }
    throw new PendingRequestCommandError('invalid_request', error.message, 400, { cause: error });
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
    handler: (ctx, input: CreateGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const { turn } = loadLiveParentTurn(
        ctx.sqlite,
        input.workspaceId,
        input.threadId,
        input.raisingTurnId
      );
      const blocking = input.blocking !== false;
      if (blocking && turn.status !== 'Running') {
        throw new PendingRequestCommandError(
          'pending_request_parent_invalid',
          `Blocking Gate requires parent Turn in Running state, found ${turn.status}.`,
          409
        );
      }
      if (!blocking && turn.status !== 'Running' && turn.status !== 'Waiting') {
        throw new PendingRequestCommandError(
          'pending_request_parent_invalid',
          `Gate requires non-terminal parent Turn, found ${turn.status}.`,
          409
        );
      }
      const expiresAt = resolveClampedExpiresAt(now, input.expiresAt, turn.record_json);
      const authContextJson = JSON.stringify({
        expiresAt,
        policyVersionId: input.policyVersionId ?? 'default',
      });

      try {
        const { output } = runObjectFactWrite(ctx.sqlite, {
          object: 'Gate',
          ownerModule: 'History',
          originalKey: `gate:create:${input.requestId}`,
          requestId: input.requestId,
          committedState: 'Pending',
          committedAt: now,
          load: (sqlite) => ({
            versionEvidence: {
              kind: 'initial',
              existingRowPresent: selectGateRow(sqlite, input.requestId) !== undefined,
            },
            liveAuthority: hasLiveWorkspaceMemberAuthority(
              sqlite,
              input.workspaceId,
              input.responsibleUserId
            ),
          }),
          apply: (sqlite) => {
            sqlite
              .prepare(
                `INSERT INTO pending_requests (
                   request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                   kind, requester_kind, agent_id, launch_id, responsible_user_id,
                   state, resolution, ending, approval_kind, title, description,
                   questions_json, authorization_context_json, governed_intent_json, tool_name,
                   claim, delivery, created_at, updated_at, schema_version
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'unclaimed', 'undelivered', ?, ?, 1)`
              )
              .run(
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
            appendControlItemInTx(sqlite, {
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
              runLifecycleTransition(sqlite, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T4',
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
                apply: (tx, turnRow) => {
                  const updatedTurn = tx
                    .prepare(
                      `UPDATE control_turns
                       SET status = 'Waiting',
                           revision = revision + 1,
                           record_json = json_set(record_json, '$.waitingGateId', ?, '$.updatedAt', ?)
                       WHERE id = ? AND status = 'Running' AND revision = ?`
                    )
                    .run(input.requestId, now, turnRow.id, turnRow.revision).changes;
                  if (updatedTurn !== 1) {
                    throw new PendingRequestCommandError(
                      'pending_request_conflict',
                      'Parent Turn state changed concurrently.',
                      409
                    );
                  }
                  return { turnId: turnRow.id, nextRevision: turnRow.revision + 1 };
                },
                intent: (_row, res) => ({
                  turnId: res.turnId,
                  waitingGateId: input.requestId,
                  revision: res.nextRevision,
                }),
              });
            }

            const inserted = selectGateRow(sqlite, input.requestId);
            if (!inserted) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'Inserted Gate row missing.',
                500
              );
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
          audit: (sqlite, record) => {
            writeGateAuditInTx(sqlite, {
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
    authorizeReplay: (ctx, input: RespondGateInput, cached: GateRecord): GateRecord => {
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const row = selectGateRow(ctx.sqlite, input.approvalRequestId);
      if (
        !row ||
        row.kind !== 'approval' ||
        row.workspace_id !== input.workspaceId ||
        row.thread_id !== input.threadId ||
        row.raising_turn_id !== input.turnId
      ) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      if (!authorizeGateDecider(ctx.sqlite, row, input.actorId, input.actorAuthority)) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      return cached;
    },
    handler: (ctx, input: RespondGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const edgeId = input.decision === 'granted' ? 'G_1' : 'G_2';
      const nextState = input.decision === 'granted' ? 'Approved' : 'Denied';
      try {
        const { output } = runLifecycleTransition(ctx.sqlite, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId,
          originalKey: `gate:${edgeId}:${input.approvalRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState,
          committedAt: now,
          load: (sqlite) => {
            const row = selectGateRow(sqlite, input.approvalRequestId);
            if (!row) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'The pending request is missing.',
                409
              );
            }
            if (row.kind !== 'approval') {
              throw new PendingRequestCommandError(
                'invalid_request',
                'Pending request is not an approval gate.',
                400
              );
            }
            if (
              row.workspace_id !== input.workspaceId ||
              row.thread_id !== input.threadId ||
              row.raising_turn_id !== input.turnId
            ) {
              throw new PendingRequestCommandError(
                'invalid_request',
                'Approval request scope mismatch.',
                400
              );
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
          authorize: (sqlite, row) =>
            authorizeGateDecider(sqlite, row, input.actorId, input.actorAuthority),
          apply: (sqlite, row) => {
            const { turn } = loadLiveParentTurn(
              sqlite,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new PendingRequestCommandError(
                'pending_request_parent_invalid',
                `Bound parent Turn is no longer active (${turn.status}).`,
                409
              );
            }
            if (
              !Number.isSafeInteger(input.expectedTurnRevision) ||
              input.expectedTurnRevision !== turn.revision
            ) {
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                `Parent Turn revision mismatch: expected ${input.expectedTurnRevision}, found ${turn.revision}.`,
                409
              );
            }
            // Truthful governed call claim / non-execution disposition (A-PRT-55/58/59):
            // A grant claims execution without falsely marking it finished before execution;
            // a denial marks the governed call finished as denied-not-executed.
            const claim: GateRecord['claim'] =
              input.decision === 'granted' ? 'claimed' : 'finished';
            const disposition: GateRecord['disposition'] =
              input.decision === 'granted' ? null : 'denied-not-executed';
            const dispositionReason = input.decision === 'granted' ? null : 'approval-denied';

            const changes = sqlite
              .prepare(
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
                 WHERE request_id = ? AND state = 'pending' AND updated_at = ?`
              )
              .run(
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
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                'Gate state or version changed concurrently.',
                409
              );
            }

            // Bound effect 1 (T5 / G_1 / G_2): append human decision Item in the same transaction.
            appendControlItemInTx(sqlite, {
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

            // Bound effect 2 (T5): resume Waiting parent Turn -> Queued in the same transaction
            // once no other pending Gates remain on the Turn.
            if (
              turn.status === 'Waiting' &&
              countRemainingPendingGatesOnTurn(sqlite, turn.id) === 0
            ) {
              runLifecycleTransition(sqlite, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T5',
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
                apply: (tx, turnRow) => {
                  const updatedTurn = tx
                    .prepare(
                      `UPDATE control_turns
                       SET status = 'Queued',
                           revision = revision + 1,
                           record_json = json_set(
                             json_remove(record_json, '$.waitingGateId'),
                             '$.lastGateDecision', ?,
                             '$.updatedAt', ?
                           )
                       WHERE id = ? AND status = 'Waiting' AND revision = ?`
                    )
                    .run(input.decision, now, turnRow.id, turnRow.revision).changes;
                  if (updatedTurn !== 1) {
                    throw new PendingRequestCommandError(
                      'pending_request_conflict',
                      'Parent Turn state changed concurrently.',
                      409
                    );
                  }
                  return { turnId: turnRow.id, nextRevision: turnRow.revision + 1 };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  decision: input.decision,
                  revision: res.nextRevision,
                }),
              });
            }

            const updated = selectGateRow(sqlite, row.request_id);
            if (!updated) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'Updated Gate row missing.',
                500
              );
            }
            return rowToGateRecord(updated);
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
          audit: (sqlite, _row, record) => {
            writeGateAuditInTx(sqlite, {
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
    authorizeReplay: (ctx, input: AnswerGateInput, cached: GateRecord): GateRecord => {
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const row = selectGateRow(ctx.sqlite, input.userInputRequestId);
      if (
        !row ||
        row.kind !== 'user-input' ||
        row.workspace_id !== input.workspaceId ||
        row.thread_id !== input.threadId
      ) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      if (!authorizeGateDecider(ctx.sqlite, row, input.actorId, input.actorAuthority)) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      return cached;
    },
    handler: (ctx, input: AnswerGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.sqlite, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_1',
          originalKey: `gate:G_1:${input.userInputRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState: 'Approved',
          committedAt: now,
          load: (sqlite) => {
            const row = selectGateRow(sqlite, input.userInputRequestId);
            if (!row) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'The pending request is missing.',
                409
              );
            }
            if (row.kind !== 'user-input') {
              throw new PendingRequestCommandError(
                'invalid_request',
                'Pending request is not a user-input gate.',
                400
              );
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new PendingRequestCommandError(
                'invalid_request',
                'User-input request scope mismatch.',
                400
              );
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
          authorize: (sqlite, row) =>
            authorizeGateDecider(sqlite, row, input.actorId, input.actorAuthority),
          apply: (sqlite, row) => {
            const { turn } = loadLiveParentTurn(
              sqlite,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new PendingRequestCommandError(
                'pending_request_parent_invalid',
                `Bound parent Turn is no longer active (${turn.status}).`,
                409
              );
            }
            if (
              !Number.isSafeInteger(input.expectedTurnRevision) ||
              input.expectedTurnRevision !== turn.revision
            ) {
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                `Parent Turn revision mismatch: expected ${input.expectedTurnRevision}, found ${turn.revision}.`,
                409
              );
            }
            const changes = sqlite
              .prepare(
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
                 WHERE request_id = ? AND state = 'pending' AND updated_at = ?`
              )
              .run(
                input.actorId,
                JSON.stringify(input.actorAuthority),
                now,
                JSON.stringify(input.answers),
                now,
                row.request_id,
                row.updated_at
              ).changes;
            if (changes !== 1) {
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                'Gate state or version changed concurrently.',
                409
              );
            }

            appendControlItemInTx(sqlite, {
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

            if (
              turn.status === 'Waiting' &&
              countRemainingPendingGatesOnTurn(sqlite, turn.id) === 0
            ) {
              runLifecycleTransition(sqlite, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T5',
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
                apply: (tx, turnRow) => {
                  const updatedTurn = tx
                    .prepare(
                      `UPDATE control_turns
                       SET status = 'Queued',
                           revision = revision + 1,
                           record_json = json_set(
                             json_remove(record_json, '$.waitingGateId'),
                             '$.lastGateDecision', 'answered',
                             '$.updatedAt', ?
                           )
                       WHERE id = ? AND status = 'Waiting' AND revision = ?`
                    )
                    .run(now, turnRow.id, turnRow.revision).changes;
                  if (updatedTurn !== 1) {
                    throw new PendingRequestCommandError(
                      'pending_request_conflict',
                      'Parent Turn state changed concurrently.',
                      409
                    );
                  }
                  return { turnId: turnRow.id, nextRevision: turnRow.revision + 1 };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  decision: 'answered',
                  revision: res.nextRevision,
                }),
              });
            }

            return rowToGateRecord(selectGateRow(sqlite, row.request_id)!);
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            answeredKeys: Object.keys(input.answers).sort(),
            generation: ctx.generation,
          }),
          audit: (sqlite, _row, record) => {
            writeGateAuditInTx(sqlite, {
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
    authorizeReplay: (ctx, input: WithdrawGateInput, cached: GateRecord): GateRecord => {
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      const row = selectGateRow(ctx.sqlite, input.pendingRequestId);
      if (!row || row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      if (!authorizeGateDecider(ctx.sqlite, row, input.actorId, input.actorAuthority)) {
        throw new PendingRequestCommandError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      return cached;
    },
    handler: (ctx, input: WithdrawGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.sqlite, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          originalKey: `gate:G_2:${input.pendingRequestId}:${input.requestId}`,
          requestId: input.requestId,
          nextState: 'Denied',
          committedAt: now,
          load: (sqlite) => {
            const row = selectGateRow(sqlite, input.pendingRequestId);
            if (!row) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'The pending request is missing.',
                409
              );
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new PendingRequestCommandError(
                'invalid_request',
                'Pending request scope mismatch.',
                400
              );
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
          authorize: (sqlite, row) =>
            authorizeGateDecider(sqlite, row, input.actorId, input.actorAuthority),
          apply: (sqlite, row) => {
            const { turn } = loadLiveParentTurn(
              sqlite,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            if (turn.status !== 'Waiting' && turn.status !== 'Running') {
              throw new PendingRequestCommandError(
                'pending_request_parent_invalid',
                `Bound parent Turn is no longer active (${turn.status}).`,
                409
              );
            }
            if (
              !Number.isSafeInteger(input.expectedTurnRevision) ||
              input.expectedTurnRevision !== turn.revision
            ) {
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                `Parent Turn revision mismatch: expected ${input.expectedTurnRevision}, found ${turn.revision}.`,
                409
              );
            }
            const resolution = row.kind === 'approval' ? 'denied' : null;
            const disposition = row.kind === 'approval' ? 'denied-not-executed' : null;
            const dispositionReason = row.kind === 'approval' ? 'withdrawn' : null;
            const changes = sqlite
              .prepare(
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
                 WHERE request_id = ? AND state = 'pending' AND updated_at = ?`
              )
              .run(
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
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                'Gate state or version changed concurrently.',
                409
              );
            }

            appendControlItemInTx(sqlite, {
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

            // Bound effect (T7): withdrawal cancels the Waiting parent Turn atomically.
            if (turn.status === 'Waiting') {
              runLifecycleTransition(sqlite, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T7',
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
                apply: (tx, turnRow) => {
                  const updatedTurn = tx
                    .prepare(
                      `UPDATE control_turns
                       SET status = 'Cancelled',
                           revision = revision + 1,
                           record_json = json_set(
                             json_remove(record_json, '$.waitingGateId'),
                             '$.terminalReason', 'gate_withdrawn',
                             '$.completedAt', ?,
                             '$.updatedAt', ?
                           )
                       WHERE id = ? AND status = 'Waiting' AND revision = ?`
                    )
                    .run(now, now, turnRow.id, turnRow.revision).changes;
                  if (updatedTurn !== 1) {
                    throw new PendingRequestCommandError(
                      'pending_request_conflict',
                      'Parent Turn state changed concurrently.',
                      409
                    );
                  }
                  return { turnId: turnRow.id, nextRevision: turnRow.revision + 1 };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  terminalReason: 'gate_withdrawn',
                  revision: res.nextRevision,
                }),
              });
            }

            return rowToGateRecord(selectGateRow(sqlite, row.request_id)!);
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            ending: 'withdrawn',
            actorId: input.actorId,
            policyVersionId: input.actorAuthority.policyVersionId,
            generation: ctx.generation,
          }),
          audit: (sqlite, _row, record) => {
            writeGateAuditInTx(sqlite, {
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
    handler: (ctx, input: ExpireGateInput): GateRecord => {
      const now = input.now ?? ctx.now;
      assertSelectedGeneration(ctx.generation, input.expectedGeneration);
      try {
        const { output } = runLifecycleTransition(ctx.sqlite, {
          object: 'Gate',
          ownerModule: 'History',
          edgeId: 'G_2',
          originalKey: `gate:G_2:expire:${input.pendingRequestId}`,
          requestId: input.pendingRequestId,
          nextState: 'Denied',
          committedAt: now,
          load: (sqlite) => {
            const row = selectGateRow(sqlite, input.pendingRequestId);
            if (!row) {
              throw new PendingRequestCommandError(
                'recovery_required',
                'The pending request is missing.',
                409
              );
            }
            if (row.workspace_id !== input.workspaceId || row.thread_id !== input.threadId) {
              throw new PendingRequestCommandError(
                'invalid_request',
                'Pending request scope mismatch.',
                400
              );
            }
            const nowMs = parseIsoMs(now);
            const expiresAtMs = parseIsoMs(
              parseAuthorizationContext(row.authorization_context_json).expiresAt
            );
            if (nowMs === null || expiresAtMs === null || nowMs < expiresAtMs) {
              throw new PendingRequestCommandError(
                'pending_request_not_expired',
                'Gate has not reached its expiry deadline yet.',
                409
              );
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
          apply: (sqlite, row) => {
            const { turn } = loadLiveParentTurn(
              sqlite,
              row.workspace_id,
              row.thread_id,
              row.raising_turn_id
            );
            const resolution = row.kind === 'approval' ? 'denied' : null;
            const disposition = row.kind === 'approval' ? 'denied-not-executed' : null;
            const changes = sqlite
              .prepare(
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
                 WHERE request_id = ? AND state = 'pending' AND updated_at = ?`
              )
              .run(resolution, now, disposition, now, row.request_id, row.updated_at).changes;
            if (changes !== 1) {
              throw new PendingRequestCommandError(
                'pending_request_conflict',
                'Gate state or version changed concurrently.',
                409
              );
            }

            appendControlItemInTx(sqlite, {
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

            // Bound effect (T6): expired blocking Gate fails the Waiting parent Turn atomically.
            if (turn.status === 'Waiting') {
              runLifecycleTransition(sqlite, {
                object: 'Turn',
                ownerModule: 'History',
                edgeId: 'T6',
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
                apply: (tx, turnRow) => {
                  const updatedTurn = tx
                    .prepare(
                      `UPDATE control_turns
                       SET status = 'Failed',
                           revision = revision + 1,
                           record_json = json_set(
                             json_remove(record_json, '$.waitingGateId'),
                             '$.failureKind', 'timeout',
                             '$.completedAt', ?,
                             '$.updatedAt', ?
                           )
                       WHERE id = ? AND status = 'Waiting' AND revision = ?`
                    )
                    .run(now, now, turnRow.id, turnRow.revision).changes;
                  if (updatedTurn !== 1) {
                    throw new PendingRequestCommandError(
                      'pending_request_conflict',
                      'Parent Turn state changed concurrently.',
                      409
                    );
                  }
                  return { turnId: turnRow.id, nextRevision: turnRow.revision + 1 };
                },
                intent: (_t, res) => ({
                  turnId: res.turnId,
                  gateRequestId: row.request_id,
                  failureKind: 'timeout',
                  revision: res.nextRevision,
                }),
              });
            }

            return rowToGateRecord(selectGateRow(sqlite, row.request_id)!);
          },
          intent: (_row, record) => ({
            requestId: record.requestId,
            ending: 'invalidated',
            reason: 'expired',
            generation: ctx.generation,
          }),
          audit: (sqlite, _row, record) => {
            writeGateAuditInTx(sqlite, {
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
    handler: (ctx, input: { readonly requestId: string }): GateRecord | null => {
      const row = selectGateRow(ctx.sqlite, input.requestId);
      return row ? rowToGateRecord(row) : null;
    },
  },

  list: {
    kind: 'read',
    op: 'gate.list',
    families: ['workspace'],
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly threadId?: string | undefined }
    ): GateRecord[] => {
      const rows = input.threadId
        ? (ctx.sqlite
            .prepare(
              `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
               WHERE workspace_id = ? AND thread_id = ?
               ORDER BY created_at ASC, request_id ASC`
            )
            .all(input.workspaceId, input.threadId) as RawGateRow[])
        : (ctx.sqlite
            .prepare(
              `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
               WHERE workspace_id = ?
               ORDER BY created_at ASC, request_id ASC`
            )
            .all(input.workspaceId) as RawGateRow[]);
      return rows.map(rowToGateRecord);
    },
  },

  lineage: {
    kind: 'read',
    op: 'gate.lineage',
    families: ['workspace'],
    handler: (ctx, input: { readonly requestId: string }): GateLineage | null => {
      const row = ctx.sqlite
        .prepare(
          `SELECT p.request_id AS requestId, p.workspace_id AS workspaceId, p.thread_id AS threadId,
                  p.raising_turn_id AS raisingTurnId, p.kind, p.responsible_user_id AS responsibleUserId,
                  p.state, p.updated_at AS updatedAt, p.authorization_context_json AS authCtxJson,
                  t.status AS parentTurnStatus, t.revision AS parentTurnRevision
           FROM pending_requests p
           LEFT JOIN control_turns t ON t.id = p.raising_turn_id AND t.thread_id = p.thread_id
           WHERE p.request_id = ?`
        )
        .get(input.requestId) as
        | {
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
          }
        | undefined;
      if (!row) return null;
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
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
    ): GateParentTurnView | null => {
      const thread = ctx.sqlite
        .prepare(
          `SELECT id, workspace_id, status, revision
           FROM control_threads WHERE id = ? AND workspace_id = ?`
        )
        .get(input.threadId, input.workspaceId) as RawThreadRow | undefined;
      if (!thread) return null;
      const turn = ctx.sqlite
        .prepare(
          `SELECT id, thread_id, status, revision, record_json
           FROM control_turns WHERE id = ? AND thread_id = ?`
        )
        .get(input.turnId, input.threadId) as RawTurnRow | undefined;
      if (!turn) return null;
      const itemRows = ctx.sqlite
        .prepare(
          `SELECT id, sequence, revision, content_json
           FROM control_product_entries
           WHERE kind = 'item' AND turn_id = ? AND is_current = 1
           ORDER BY sequence ASC`
        )
        .all(input.turnId) as Array<{
        id: string;
        sequence: number;
        revision: number;
        content_json: string;
      }>;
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

/** Sealed operation tokens exported through History port P189. */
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
  const idempotency: StorageWriteIdempotency = {
    commandName: 'approval.respond',
    requestId: input.requestId,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      approvalRequestId: input.approvalRequestId,
    },
    inputHash: sha256CanonicalJson({
      approvalRequestId: input.approvalRequestId,
      decision: input.decision,
      threadId: input.threadId,
      turnId: input.turnId,
      workspaceId: input.workspaceId,
    }),
    responseKind: 'approval',
    responseId: input.approvalRequestId,
  };
  const { replayed, value } = await client.write(target, gateStorageOps.respond, input, {
    ...options,
    idempotency,
  });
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
  const idempotency: StorageWriteIdempotency = {
    commandName: 'user_input.answer',
    requestId: input.requestId,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      userInputRequestId: input.userInputRequestId,
    },
    inputHash: sha256CanonicalJson({
      answers: input.answers,
      threadId: input.threadId,
      userInputRequestId: input.userInputRequestId,
      workspaceId: input.workspaceId,
    }),
    responseKind: 'pending_request',
    responseId: input.userInputRequestId,
  };
  const { replayed, value } = await client.write(target, gateStorageOps.answer, input, {
    ...options,
    idempotency,
  });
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
  const idempotency: StorageWriteIdempotency = {
    commandName: 'pending_request.withdraw',
    requestId: input.requestId,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      pendingRequestId: input.pendingRequestId,
    },
    inputHash: sha256CanonicalJson({
      pendingRequestId: input.pendingRequestId,
      threadId: input.threadId,
      workspaceId: input.workspaceId,
    }),
    responseKind: 'pending_request',
    responseId: input.pendingRequestId,
  };
  const { replayed, value } = await client.write(target, gateStorageOps.withdraw, input, {
    ...options,
    idempotency,
  });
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

/** Reads one Gate record off the Main loop. */
export async function getGate(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  requestId: string
): Promise<GateRecord | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.get, { requestId });
}

/** Lists Gate records for a Workspace (optionally filtered to one Thread) off the Main loop. */
export async function listGates(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  workspaceId: string,
  threadId?: string
): Promise<GateRecord[]> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.list, {
    workspaceId,
    threadId,
  });
}

/** Reads minimal Gate lineage and independent version facts off the Main loop. */
export async function readGateLineage(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  requestId: string
): Promise<GateLineage | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.lineage, { requestId });
}

/** Reads a Gate's bound parent Turn and its current Items off the Main loop through History. */
export async function readGateParentTurn(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): Promise<GateParentTurnView | null> {
  return getCoreStorageClient(dataRoot).read(target, gateStorageOps.readTurn, input);
}
