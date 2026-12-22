import { isMainThread } from 'node:worker_threads';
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
  registerStorageRead,
  registerStorageWrite,
  type StorageWriteIdempotency,
} from '../storage/core-write-operation-table.js';
import { runLifecycleTransition, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { PendingRequestCommandError } from './pending-request-error.js';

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
  readonly claim: 'unclaimed' | 'claimed' | 'finished';
  readonly delivery: 'undelivered' | 'frozen' | 'delivered' | 'delivery-unknown' | 'closed-out';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workerThreadExecuted?: boolean | undefined;
}

/** Alias preserving the domain record name used by pending-request operations. */
export type PendingRequestRecord = GateRecord;

export interface CreateGateInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly kind: 'approval' | 'user-input';
  readonly requesterKind: GateRecord['requesterKind'];
  readonly responsibleUserId: string;
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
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
  readonly requestId: string;
  readonly now?: string | undefined;
}

export interface AnswerGateInput {
  readonly userInputRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly actorId: string;
  readonly requestId: string;
  readonly now?: string | undefined;
}

export interface WithdrawGateInput {
  readonly pendingRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly actorId: string;
  readonly requestId: string;
  readonly now?: string | undefined;
}

export interface GateLineage {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly kind: 'approval' | 'user-input';
  readonly responsibleUserId: string;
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
  readonly governed_intent_json: string | null;
  readonly claim: GateRecord['claim'];
  readonly delivery: GateRecord['delivery'];
  readonly created_at: string;
  readonly updated_at: string;
}

const SELECT_GATE_COLUMNS = `
  request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
  kind, requester_kind, agent_id, launch_id, responsible_user_id,
  state, resolution, deciding_actor_kind, deciding_actor_id, decided_at,
  answer_map_json, ending, ending_actor_kind, ending_actor_id, ended_at,
  approval_kind, title, description, questions_json, governed_intent_json,
  claim, delivery, created_at, updated_at
`;

function rowToGateRecord(row: RawGateRow): GateRecord {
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
    claim: row.claim,
    delivery: row.delivery,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    workerThreadExecuted: !isMainThread,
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

/**
 * Checks live Workspace membership authority inside the deciding SQLite transaction (A-POL-65, A-PRT-54).
 *
 * When `workspace_members` is present, the acting human must hold an active membership row in the
 * Workspace; fails closed if membership is missing or removed.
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

function writeGateAuditInTx(
  sqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly itemId: string;
    readonly requestId: string;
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
      JSON.stringify({ kind: 'user', id: input.actorId }),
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
// Single generic off-Main storage registrations (zero per-domain message kinds)
// ---------------------------------------------------------------------------

registerStorageWrite<CreateGateInput, GateRecord>('gate.create', (ctx, input) => {
  const now = input.now ?? ctx.now;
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
               questions_json, governed_intent_json, claim, delivery,
               created_at, updated_at, schema_version
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?, ?, 'unclaimed', 'undelivered', ?, ?, 1)`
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
            input.governedIntent ? JSON.stringify(input.governedIntent) : null,
            now,
            now
          );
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
        kind: record.kind,
      }),
      audit: (sqlite, record) => {
        writeGateAuditInTx(sqlite, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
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
});

registerStorageWrite<RespondGateInput, GateRecord>('gate.respond', (ctx, input) => {
  const now = input.now ?? ctx.now;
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
        return {
          row,
          currentState: gateLifecycleState(row),
          versionEvidence: {
            kind: 'generation',
            expected: row.updated_at,
            actual: row.updated_at,
          },
        };
      },
      authorize: (sqlite, row) =>
        hasLiveWorkspaceMemberAuthority(sqlite, row.workspace_id, input.actorId),
      apply: (sqlite, row) => {
        const changes = sqlite
          .prepare(
            `UPDATE pending_requests
             SET state = 'resolved',
                 resolution = ?,
                 deciding_actor_kind = 'user',
                 deciding_actor_id = ?,
                 decided_at = ?,
                 claim = 'finished',
                 updated_at = ?
             WHERE request_id = ? AND state = 'pending'`
          )
          .run(input.decision, input.actorId, now, now, row.request_id).changes;
        if (changes !== 1) {
          throw new PendingRequestCommandError(
            'pending_request_already_decided',
            'Gate is no longer pending.',
            409
          );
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
      }),
      audit: (sqlite, _row, record) => {
        writeGateAuditInTx(sqlite, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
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
});

registerStorageWrite<AnswerGateInput, GateRecord>('gate.answer', (ctx, input) => {
  const now = input.now ?? ctx.now;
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
        return {
          row,
          currentState: gateLifecycleState(row),
          versionEvidence: {
            kind: 'generation',
            expected: row.updated_at,
            actual: row.updated_at,
          },
        };
      },
      authorize: (sqlite, row) =>
        hasLiveWorkspaceMemberAuthority(sqlite, row.workspace_id, input.actorId),
      apply: (sqlite, row) => {
        const changes = sqlite
          .prepare(
            `UPDATE pending_requests
             SET state = 'resolved',
                 resolution = 'answered',
                 deciding_actor_kind = 'user',
                 deciding_actor_id = ?,
                 decided_at = ?,
                 answer_map_json = ?,
                 claim = 'finished',
                 updated_at = ?
             WHERE request_id = ? AND state = 'pending'`
          )
          .run(input.actorId, now, JSON.stringify(input.answers), now, row.request_id).changes;
        if (changes !== 1) {
          throw new PendingRequestCommandError(
            'pending_request_already_decided',
            'Gate is no longer pending.',
            409
          );
        }
        return rowToGateRecord(selectGateRow(sqlite, row.request_id)!);
      },
      intent: (_row, record) => ({
        requestId: record.requestId,
        actorId: input.actorId,
        answeredKeys: Object.keys(input.answers).sort(),
      }),
      audit: (sqlite, _row, record) => {
        writeGateAuditInTx(sqlite, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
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
});

registerStorageWrite<WithdrawGateInput, GateRecord>('gate.withdraw', (ctx, input) => {
  const now = input.now ?? ctx.now;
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
        return {
          row,
          currentState: gateLifecycleState(row),
          versionEvidence: {
            kind: 'generation',
            expected: row.updated_at,
            actual: row.updated_at,
          },
        };
      },
      authorize: (sqlite, row) =>
        hasLiveWorkspaceMemberAuthority(sqlite, row.workspace_id, input.actorId),
      apply: (sqlite, row) => {
        const resolution = row.kind === 'approval' ? 'denied' : null;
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
                 updated_at = ?
             WHERE request_id = ? AND state = 'pending'`
          )
          .run(resolution, input.actorId, now, now, row.request_id).changes;
        if (changes !== 1) {
          throw new PendingRequestCommandError(
            'pending_request_already_decided',
            'Gate is no longer pending.',
            409
          );
        }
        return rowToGateRecord(selectGateRow(sqlite, row.request_id)!);
      },
      intent: (_row, record) => ({
        requestId: record.requestId,
        ending: 'withdrawn',
        actorId: input.actorId,
      }),
      audit: (sqlite, _row, record) => {
        writeGateAuditInTx(sqlite, {
          workspaceId: record.workspaceId,
          threadId: record.threadId,
          turnId: record.raisingTurnId,
          itemId: record.requestItemId,
          requestId: record.requestId,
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
});

registerStorageRead<{ readonly requestId: string }, GateRecord | null>('gate.get', (ctx, input) => {
  const row = selectGateRow(ctx.sqlite, input.requestId);
  return row ? rowToGateRecord(row) : null;
});

registerStorageRead<
  { readonly workspaceId: string; readonly threadId?: string | undefined },
  GateRecord[]
>('gate.list', (ctx, input) => {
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
});

registerStorageRead<{ readonly requestId: string }, GateLineage | null>(
  'gate.lineage',
  (ctx, input) => {
    const row = ctx.sqlite
      .prepare(
        `SELECT request_id AS requestId, workspace_id AS workspaceId, thread_id AS threadId,
                raising_turn_id AS raisingTurnId, kind, responsible_user_id AS responsibleUserId
         FROM pending_requests WHERE request_id = ?`
      )
      .get(input.requestId) as GateLineage | undefined;
    return row ?? null;
  }
);

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Builds the canonical `StorageDbTarget` for one Workspace SQLite database file. */
export function workspaceStorageTarget(workspaceId: string, dbPath: string): StorageDbTarget {
  return {
    dbKey: `workspace:${workspaceId}`,
    dbPath,
    scope: 'workspace',
  };
}

/** Creates a `Pending` Gate through the single off-Main storage worker. */
export async function createGate(
  dataRoot: string,
  target: StorageDbTarget,
  input: CreateGateInput
): Promise<GateRecord> {
  const client = getCoreStorageClient(dataRoot);
  const { value } = await client.write<CreateGateInput, GateRecord>(target, 'gate.create', input);
  return value;
}

/** Transitions an approval Gate (`G_1` Approved or `G_2` Denied) atomically off-Main with idempotency. */
export async function respondGate(
  dataRoot: string,
  target: StorageDbTarget,
  input: RespondGateInput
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
  const { replayed, value } = await client.write<RespondGateInput, GateRecord>(
    target,
    'gate.respond',
    input,
    { idempotency }
  );
  return { replayed, record: value };
}

/** Transitions a user-input Gate (`G_1` Approved / answered) atomically off-Main with idempotency. */
export async function answerGate(
  dataRoot: string,
  target: StorageDbTarget,
  input: AnswerGateInput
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
  const { replayed, value } = await client.write<AnswerGateInput, GateRecord>(
    target,
    'gate.answer',
    input,
    { idempotency }
  );
  return { replayed, record: value };
}

/** Withdraws a pending Gate (`G_2` Denied / ended) atomically off-Main with idempotency. */
export async function withdrawGate(
  dataRoot: string,
  target: StorageDbTarget,
  input: WithdrawGateInput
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
  const { replayed, value } = await client.write<WithdrawGateInput, GateRecord>(
    target,
    'gate.withdraw',
    input,
    { idempotency }
  );
  return { replayed, record: value };
}

/** Reads one Gate record off the Main loop. */
export async function getGate(
  dataRoot: string,
  target: StorageDbTarget,
  requestId: string
): Promise<GateRecord | null> {
  return getCoreStorageClient(dataRoot).read<{ readonly requestId: string }, GateRecord | null>(
    target,
    'gate.get',
    { requestId }
  );
}

/** Lists Gate records for a Workspace (optionally filtered to one Thread) off the Main loop. */
export async function listGates(
  dataRoot: string,
  target: StorageDbTarget,
  workspaceId: string,
  threadId?: string
): Promise<GateRecord[]> {
  return getCoreStorageClient(dataRoot).read<
    { readonly workspaceId: string; readonly threadId?: string | undefined },
    GateRecord[]
  >(target, 'gate.list', { workspaceId, threadId });
}

/** Reads minimal Gate lineage off the Main loop. */
export async function readGateLineage(
  dataRoot: string,
  target: StorageDbTarget,
  requestId: string
): Promise<GateLineage | null> {
  return getCoreStorageClient(dataRoot).read<{ readonly requestId: string }, GateLineage | null>(
    target,
    'gate.lineage',
    { requestId }
  );
}
