import { isDeepStrictEqual } from 'node:util';
import type { ActionLink } from '@openkit/app-api-schemas';
import {
  AuditAuthenticationSchema,
  type AuditEvent,
  allocateEntityId,
  compareCodeUnits,
  type KernelAuditEvent,
  KernelAuditEventSchema,
  KernelAuditEvidenceSchema,
  type KnowledgeOwnerScope,
  PolicyInvocationV1Schema,
  PolicyWriteOutcomeV1Schema,
  RequestIdSchema,
  SupplyPublicationEvidenceV1Schema,
  writeRetainedV1,
} from '@openkit/protocol';
import { readThreadRow } from './history/history-records.js';
import { OperationError } from './operation-error-core.js';
import { readAuditEventRowV1 } from './policy/retained-records-v1.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from './storage/core-write-entry.js';
import type { StorageReadOperationToken } from './storage/core-write-operation-table.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from './storage/core-write-operation-table.js';
import {
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from './storage/storage-caller.js';
import {
  coreTarget,
  serverKnowledgeTarget,
  userTarget,
  workspaceTarget,
} from './storage/workspace-target.js';

/** Attribution and facts of one audit event. */
export interface AuditEventInput {
  /** Stable audit event id for deterministic tests. */
  auditEventId?: string;
  /** Workspace affected by one Core-owned lifecycle event. */
  workspaceId?: string | null;
  /** Protocol version when the producer records one. */
  protocolVersion?: string;
  /** Thread lineage when available. */
  threadId?: string | null;
  /** Turn lineage when available. */
  turnId?: string | null;
  /** Item lineage when available. */
  itemId?: string | null;
  /** Capability call lineage when available. */
  capabilityCallId?: string | null;
  /** Permission decision lineage when available. */
  permissionDecisionId?: string | null;
  /** Vault grant lineage when available. */
  vaultGrantId?: string | null;
  /** Request id when available. */
  requestId?: string | null;
  /** Exact authenticated actor reference when available. */
  actor?: AuditEvent['actor'];
  /** Evidence of who handed on the work; it grants nothing. */
  delegatedBy?: AuditEvent['delegatedBy'];
  /** Allowlisted non-secret authentication method and credential record id. */
  authentication?: AuditEvent['authentication'];
  /** Exact affected subject reference when available. */
  subject?: AuditEvent['subject'];
  /** Agent lineage when available. */
  agentId?: string | null;
  /** AgentSession lineage when available. */
  launchId?: string | null;
  /** Audit category. */
  category?: AuditEvent['category'];
  /** Stable action name. */
  action: string;
  /** Redacted resource reference. */
  resource?: string | null;
  /** Positive authority revision after the mutation when applicable. */
  resourceRevision?: number | null;
  /** Exact notebook admission facts, never page bodies or a reusable permission. */
  notebookAdmission?: AuditEvent['notebookAdmission'];
  /** Exact non-secret participant evidence. */
  policyInvocation?: AuditEvent['policyInvocation'];
  /** Exact Policy write persistence and activation outcome. */
  policyWriteOutcome?: AuditEvent['policyWriteOutcome'];
  /** Exact redacted lifecycle facts owned by the Core Audit store. */
  kernelEvidence?: KernelAuditEvent['kernelEvidence'];
  /** Versioned per-target Supply publication proof carried on Core and Workspace completion rows. */
  supplyPublication?: KernelAuditEvent['supplyPublication'];
  /** Event outcome. */
  outcome: AuditEvent['outcome'];
  /** Event severity. */
  severity?: AuditEvent['severity'];
  /** Redacted summary. */
  summary: string;
  /** Stable error code when applicable. */
  errorCode?: string | null;
  /** Event occurrence timestamp. */
  occurredAt?: Date;
  /** Storage creation time. */
  now?: Date;
}

/** Validated audit event with its fixed identity and times. */
export type PreparedAuditEvent = KernelAuditEvent & { createdAt: string; occurredAt: string };

/**
 * Builds the existing validated Audit value without writing or authorizing it.
 *
 * @param input Existing attribution and event fields, without a database capability.
 * @returns Audit value for the caller's owning transaction.
 */
export function prepareAuditEvent(input: AuditEventInput): PreparedAuditEvent {
  const { now: _now, occurredAt: _occurredAt, ...facts } = input;
  assertNoUnsafeAuditValue(facts);
  const createdAt = (input.now ?? new Date()).toISOString();
  const occurredAt = (input.occurredAt ?? input.now ?? new Date()).toISOString();
  const event = KernelAuditEventSchema.parse({
    id: input.auditEventId ?? allocateEntityId('aud'),
    workspaceId: input.workspaceId ?? null,
    protocolVersion: input.protocolVersion,
    threadId: input.threadId ?? null,
    turnId: input.turnId ?? null,
    itemId: input.itemId ?? null,
    capabilityCallId: input.capabilityCallId ?? null,
    permissionDecisionId: input.permissionDecisionId ?? null,
    vaultGrantId: input.vaultGrantId ?? null,
    requestId: protocolRequestIdOrNull(input.requestId),
    actor: input.actor ?? null,
    ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
    ...(input.authentication ? { authentication: input.authentication } : {}),
    subject: input.subject ?? null,
    agentId: input.agentId ?? null,
    launchId: input.launchId ?? null,
    category: input.category ?? 'system',
    action: input.action,
    resource: input.resource ?? null,
    resourceRevision: input.resourceRevision ?? null,
    ...(input.notebookAdmission ? { notebookAdmission: input.notebookAdmission } : {}),
    ...(input.policyInvocation === undefined ? {} : { policyInvocation: input.policyInvocation }),
    ...(input.policyWriteOutcome === undefined
      ? {}
      : { policyWriteOutcome: input.policyWriteOutcome }),
    ...(input.kernelEvidence === undefined ? {} : { kernelEvidence: input.kernelEvidence }),
    ...(input.supplyPublication === undefined
      ? {}
      : { supplyPublication: input.supplyPublication }),
    outcome: input.outcome,
    severity: input.severity ?? 'info',
    summary: input.summary,
    errorCode: input.errorCode ?? null,
    createdAt,
    occurredAt,
  });

  return { ...event, createdAt, occurredAt };
}

/** Typed Worker-environment purge decision columns carried on Workspace `audit_events` (S3 §4.5). */
export interface PurgeAuditColumns {
  readonly inputHash: string;
  readonly outcome: 'purged' | 'retained' | 'unknown';
  readonly state: 'purge-pending' | 'purged' | 'unknown';
  readonly revision: number;
  readonly decidedAt: string;
}

/**
 * Appends one prepared audit event inside the caller's own storage operation.
 *
 * Use this for every audit that belongs to an effect, so that both commit or neither does. The
 * function grants no authority. The event keeps the identity that `prepareAuditEvent` gave it.
 */
export function appendAuditEvent(
  tx: Pick<StorageWriteTx, 'run'>,
  input: KernelAuditEvent,
  extras?: { readonly purgeDecision?: PurgeAuditColumns | undefined }
): void {
  assertNoUnsafeAuditValue(input);
  const event = KernelAuditEventSchema.parse(input);
  const purge = extras?.purgeDecision;
  // Omit unknown optional authentication so snapshot rollback keeps its captured native format.
  const values = {
    audit_event_id: event.id,
    schema_version: writeRetainedV1(event).schemaVersion,
    workspace_id: event.workspaceId,
    protocol_version: event.protocolVersion ?? null,
    thread_id: event.threadId,
    turn_id: event.turnId,
    item_id: event.itemId,
    capability_call_id: event.capabilityCallId,
    permission_decision_id: event.permissionDecisionId,
    vault_grant_id: event.vaultGrantId,
    request_id: event.requestId,
    actor_json: event.actor === null ? null : JSON.stringify(event.actor),
    ...(event.delegatedBy === undefined
      ? {}
      : { delegated_by_json: JSON.stringify(event.delegatedBy) }),
    ...(event.authentication === undefined
      ? {}
      : { authentication_json: JSON.stringify(event.authentication) }),
    subject_json: event.subject === null ? null : JSON.stringify(event.subject),
    agent_id: event.agentId,
    launch_id: event.launchId,
    category: event.category,
    action: event.action,
    resource: event.resource,
    resource_revision: event.resourceRevision,
    policy_invocation_json:
      event.policyInvocation === undefined ? null : JSON.stringify(event.policyInvocation),
    policy_write_outcome_json:
      event.policyWriteOutcome === undefined ? null : JSON.stringify(event.policyWriteOutcome),
    notebook_admission_json:
      event.notebookAdmission === undefined ? null : JSON.stringify(event.notebookAdmission),
    ...(event.kernelEvidence === undefined
      ? {}
      : { kernel_evidence_json: JSON.stringify(event.kernelEvidence) }),
    ...(event.supplyPublication === undefined
      ? {}
      : { supply_publication_json: JSON.stringify(event.supplyPublication) }),
    ...(purge === undefined
      ? {}
      : {
          purge_input_hash: purge.inputHash,
          purge_outcome: purge.outcome,
          purge_state: purge.state,
          purge_revision: purge.revision,
          purge_decided_at: purge.decidedAt,
        }),
    outcome: event.outcome,
    severity: event.severity,
    summary: event.summary,
    error_code: event.errorCode,
    created_at: event.createdAt,
    occurred_at: event.occurredAt,
  };
  const columns = Object.keys(values);
  tx.run(
    `INSERT INTO audit_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    ...Object.values(values).map((value) => value ?? null)
  );
}

/** Keeps new notebook admission evidence in its existing exact database owner; facts confer no permission. */
function assertNotebookAuditScope(
  admission: AuditEvent['notebookAdmission'],
  ownerScope: KnowledgeOwnerScope | null
): void {
  if (admission && !isDeepStrictEqual(admission.ownerScope, ownerScope))
    throw new Error('Notebook Audit owner does not match its database.');
}

/** Reads the audit events of one database, or of one Workspace in it, in stable storage order. */
export function readAuditEvents(tx: StorageReadTx, workspaceId?: string): KernelAuditEvent[] {
  return (
    workspaceId === undefined
      ? tx.all('SELECT * FROM audit_events ORDER BY created_at, audit_event_id')
      : tx.all(
          'SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY created_at, audit_event_id',
          workspaceId
        )
  ).map(auditEventFromRow);
}

/** Reads an exact Turn's recorded successful Stop. */
export function readTurnInterruptAudit(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string
): AuditEvent | null {
  const row = tx.get(
    `SELECT * FROM audit_events WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
       AND action = 'turn.interrupt' AND outcome = 'succeeded' AND resource = ?
     ORDER BY created_at DESC, audit_event_id DESC LIMIT 1`,
    workspaceId,
    threadId,
    turnId,
    `turn:${turnId}`
  );
  return row ? auditEventFromRow(row) : null;
}

/** Checks whether the helper previously returned a receipt for this exact App-update start. */
export function hasAppUpdateStartHandoff(tx: StorageReadTx, requestId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM audit_events WHERE turn_id IS NULL AND action = 'app.update.start.handoff'
         AND workspace_id IS NULL AND outcome = 'succeeded'
         AND request_id = ? COLLATE NOCASE AND resource = ? COLLATE NOCASE LIMIT 1`,
      requestId,
      `app-update:${requestId}`
    ) !== undefined
  );
}

interface AuditRecordPayload {
  readonly dbKey: string;
  readonly event: PreparedAuditEvent;
  readonly deduplicate?:
    | {
        readonly action: string;
        readonly resource: string;
        readonly since: string;
      }
    | undefined;
}

/** Which audit events a page takes, newest first. */
export interface AuditPageRequest {
  readonly filter: {
    readonly turnId?: string | undefined;
    readonly itemId?: string | undefined;
    readonly capabilityCallId?: string | undefined;
  };
  readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
  readonly limit?: number | undefined;
}

export interface AuditPage {
  readonly actionLinks?: readonly ActionLink[];
  readonly events: readonly KernelAuditEvent[];
  readonly more: boolean;
}

/** Rows that one step of a page reads from the database. */
const AUDIT_PAGE_STEP = 200;

/**
 * Reads one page. An event of a Thread that the caller may not see, or whose Thread cannot be
 * read, is left out. `threads` is the Workspace database when the page is the server database.
 */
export function readPage(
  tx: StorageReadTx,
  payload: AuditPagePayload,
  threads: StorageReadTx = tx
): AuditPage {
  const { workspaceId, caller, filter, limit = Number.POSITIVE_INFINITY } = payload;
  const events: KernelAuditEvent[] = [];
  const visible = new Map<string, boolean>();
  const mayRead = (threadId: string): boolean => {
    let answer = visible.get(threadId);
    if (answer === undefined) {
      const row = workspaceId
        ? readThreadRow(threads, { kind: 'workspace', workspaceId }, threadId)
        : null;
      answer = row !== null && mayReadThreadRecord(row.thread, caller);
      visible.set(threadId, answer);
    }
    return answer;
  };
  const selectors = Object.entries({
    workspace_id: workspaceId,
    turn_id: filter.turnId,
    item_id: filter.itemId,
    capability_call_id: filter.capabilityCallId,
  }).filter(([, value]) => value != null);
  let after = payload.after;
  for (;;) {
    const conditions = [
      ...selectors.map(([column]) => `${column} = ?`),
      ...(after ? ['(created_at, audit_event_id) < (?, ?)'] : []),
    ];
    const rows = tx.all<{ readonly created_at: string; readonly audit_event_id: string }>(
      `SELECT * FROM audit_events ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY created_at DESC, audit_event_id DESC LIMIT ${AUDIT_PAGE_STEP}`,
      ...selectors.map(([, value]) => value),
      ...(after ? [after.createdAt, after.id] : [])
    );
    for (const row of rows) {
      const event = auditEventFromRow(row);
      if (workspaceId && event.threadId && !mayRead(event.threadId)) continue;
      if (events.length === limit) return { events, more: true };
      events.push(event);
    }
    const last = rows.at(-1);
    if (!last || rows.length < AUDIT_PAGE_STEP) return { events, more: false };
    after = { createdAt: last.created_at, id: last.audit_event_id };
  }
}

export interface WorkspaceAuditPageRequest extends AuditPageRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly caller: StorageCaller;
}

interface AuditPagePayload extends AuditPageRequest {
  readonly dbKey: string;
  readonly workspaceId: string | null;
  readonly caller: StorageCaller;
}

/** A page of the server events that name one Workspace. */
interface WorkspaceServerAuditPagePayload extends AuditPageRequest {
  readonly dbKey: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
}

interface AuditListPayload {
  readonly tellSourceIds?: readonly string[];
  readonly dbKey: string;
  readonly workspaceId?: string | undefined;
  readonly caller: StorageCaller;
}

/** Entry's storage operations for audit events that belong to no other write, and for audit reads. */
export const auditStorageOperations = defineOwnerStorageOperations('Entry', {
  record: {
    kind: 'write',
    op: 'audit.record',
    families: ['core', 'workspace', 'user', 'app', 'server-knowledge'],
    validateInput: (value: unknown): AuditRecordPayload => {
      const payload = value as AuditRecordPayload;
      return {
        dbKey: String(payload.dbKey),
        event: KernelAuditEventSchema.parse(payload.event) as PreparedAuditEvent,
        ...(payload.deduplicate === undefined
          ? {}
          : {
              deduplicate: {
                action: String(payload.deduplicate.action),
                resource: String(payload.deduplicate.resource),
                since: String(payload.deduplicate.since),
              },
            }),
      };
    },
    bindSubject: (payload: AuditRecordPayload) => payload.dbKey,
    // Core records what it observed. The event names its actor and gives that actor no access.
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, payload: AuditRecordPayload) => {
      if (payload.deduplicate) {
        // An event with a derived id (UUIDv5) stands for its own occurrence only. Earlier releases gave
        // the event an allocated id (UUIDv7), so only such a one is found by its action and time.
        const existing = ctx.tx.get(
          `SELECT 1 FROM audit_events
           WHERE audit_event_id = ?
              OR (substr(audit_event_id, 19, 1) = '7'
                  AND action = ? AND resource = ? AND outcome = 'succeeded' AND created_at >= ?)
           LIMIT 1`,
          payload.event.id,
          payload.deduplicate.action,
          payload.deduplicate.resource,
          payload.deduplicate.since
        );
        if (existing) return null;
      }
      appendAuditEvent(ctx.tx, payload.event);
      return null;
    },
  },
  list: {
    kind: 'read',
    op: 'audit.list',
    families: ['core', 'workspace', 'user', 'app', 'server-knowledge'],
    validateInput: (value: unknown): AuditListPayload => {
      const payload = value as AuditListPayload;
      if (
        payload.tellSourceIds &&
        (payload.caller.kind !== 'core' || payload.tellSourceIds.length > 256)
      )
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'tell-sources',
          stage: 'validate',
        });
      return {
        ...(payload.tellSourceIds && { tellSourceIds: payload.tellSourceIds }),
        dbKey: String(payload.dbKey),
        ...(payload.workspaceId === undefined ? {} : { workspaceId: String(payload.workspaceId) }),
        caller: parseStorageCaller(payload.caller),
      };
    },
    bindSubject: (payload: AuditListPayload) => payload.dbKey,
    authorize: (ctx, payload: AuditListPayload) =>
      ctx.scope === 'workspace'
        ? authorizeWorkspaceCaller(ctx, ctx.dbKey.slice('workspace:'.length), payload.caller)
        : authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) => value as KernelAuditEvent[],
    handler: (ctx, payload: AuditListPayload) =>
      payload.tellSourceIds
        ? ctx.tx
            .all(
              `SELECT * FROM audit_events
        WHERE resource IN (SELECT 'knowledge-source:' || value FROM json_each(?))
          AND ((action = 'knowledge.source.register' AND outcome='succeeded')
           OR (action IN ('knowledge.tell','knowledge.server.tell','memory.tell') AND outcome='denied'))
        LIMIT 512`,
              JSON.stringify(payload.tellSourceIds)
            )
            .map(auditEventFromRow)
        : readAuditEvents(ctx.tx, payload.workspaceId),
  },
  page: {
    kind: 'read',
    op: 'audit.page',
    families: ['core', 'workspace', 'server-knowledge'],
    validateInput: (value: unknown): AuditPagePayload => {
      const payload = value as AuditPagePayload;
      const { limit } = payload;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'limit',
          stage: 'validate',
        });
      return { ...payload, caller: parseStorageCaller(payload.caller) };
    },
    bindSubject: (payload: AuditPagePayload) => payload.dbKey,
    authorize: (ctx, { workspaceId, caller }: AuditPagePayload) =>
      workspaceId === null
        ? authorizeServerCaller(caller)
        : authorizeWorkspaceCaller(ctx, workspaceId, caller),
    validateOutput: (value: unknown) => value as AuditPage,
    handler: (ctx, payload: AuditPagePayload) => readPage(ctx.tx, payload),
  },
  /** Records a server Audit event once per `(action, resource)` in one atomic transaction (`S-6`). */
  recordOnceForResource: {
    kind: 'write',
    op: 'audit.record-once-for-resource',
    families: ['core'],
    validateInput: (value: unknown): AuditRecordPayload => {
      const payload = value as AuditRecordPayload;
      const event = KernelAuditEventSchema.parse(payload.event) as PreparedAuditEvent;
      if (!event.resource) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'resource',
          stage: 'validate',
        });
      }
      return { dbKey: 'core', event };
    },
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as { readonly recorded: boolean },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, payload: AuditRecordPayload) => {
      const existing = ctx.tx.get(
        `SELECT 1 FROM audit_events
         WHERE action = ? AND resource = ? AND outcome = 'succeeded' LIMIT 1`,
        payload.event.action,
        payload.event.resource
      );
      if (existing) return { recorded: false };
      appendAuditEvent(ctx.tx, payload.event);
      return { recorded: true };
    },
  },
  /** Reads the newest succeeded timestamp for one server Audit action (and optional exact resource). */
  lastActionTimestamp: {
    kind: 'read',
    op: 'audit.last-action-timestamp',
    families: ['core'],
    validateInput: (value: unknown): { readonly action: string; readonly resource?: string } => {
      const payload = value as { action?: unknown; resource?: unknown };
      if (typeof payload?.action !== 'string' || payload.action.length === 0) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'action',
          stage: 'validate',
        });
      }
      return {
        action: payload.action,
        ...(typeof payload.resource === 'string' && payload.resource.length > 0
          ? { resource: payload.resource }
          : {}),
      };
    },
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as string | null,
    handler: (ctx, payload: { readonly action: string; readonly resource?: string }) => {
      const row = payload.resource
        ? ctx.tx.get<{ occurredAt: string }>(
            `SELECT occurred_at AS occurredAt FROM audit_events
             WHERE action = ? AND resource = ? AND outcome = 'succeeded'
             ORDER BY created_at DESC LIMIT 1`,
            payload.action,
            payload.resource
          )
        : ctx.tx.get<{ occurredAt: string }>(
            `SELECT occurred_at AS occurredAt FROM audit_events
             WHERE action = ? AND outcome = 'succeeded'
             ORDER BY created_at DESC LIMIT 1`,
            payload.action
          );
      return row?.occurredAt ?? null;
    },
  },
  /** Server events of one Workspace. Membership and Threads are read from that Workspace. */
  pageOfWorkspace: {
    kind: 'read',
    op: 'audit.page-of-workspace',
    families: ['core'],
    readsOwnerOf: ({ workspaceId }: WorkspaceServerAuditPagePayload) => ({
      scope: 'workspace' as const,
      workspaceId,
    }),
    validateInput: (value: unknown): WorkspaceServerAuditPagePayload => {
      const payload = value as WorkspaceServerAuditPagePayload;
      const { limit, workspaceId } = payload;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'limit',
          stage: 'validate',
        });
      if (typeof workspaceId !== 'string' || workspaceId.length === 0)
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'workspace',
          stage: 'validate',
        });
      return {
        ...payload,
        dbKey: 'core',
        workspaceId,
        caller: parseStorageCaller(payload.caller),
      };
    },
    bindSubject: () => 'core',
    authorize: (ctx, { workspaceId, caller }: WorkspaceServerAuditPagePayload) =>
      ctx.ownerTx
        ? authorizeWorkspaceCaller({ ...ctx, workspaceTx: ctx.ownerTx }, workspaceId, caller)
        : { allowed: false as const, refusal: 'forbidden' },
    validateOutput: (value: unknown) => value as AuditPage,
    handler: (ctx, payload: WorkspaceServerAuditPagePayload) => {
      if (!ctx.ownerTx)
        throw new StorageOperationRefusalError('forbidden', {
          owner: 'Entry',
          check: 'workspace',
          stage: 'read',
        });
      return readPage(ctx.tx, payload, ctx.ownerTx);
    },
  },
});

/** Records one audit event that belongs to no other write. Await it: a refusal is a lost record. */
async function recordStandalone(
  dataRoot: string,
  target: StorageDbTarget,
  event: PreparedAuditEvent,
  deduplicate?: AuditRecordPayload['deduplicate']
): Promise<AuditEvent> {
  await getCoreStorageClient(dataRoot).write(target, auditStorageOperations.ops.record, {
    dbKey: target.dbKey,
    event,
    ...(deduplicate === undefined ? {} : { deduplicate }),
  });
  return event;
}

/** Reads the original teller and the decision on that Source in its own notebook. */
export async function readTellEvents(
  dataRoot: string,
  owner: KnowledgeOwnerScope,
  tellSourceIds: readonly string[],
  signal?: AbortSignal
) {
  const target =
    owner.kind === 'workspace'
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal })
      : owner.kind === 'user'
        ? userTarget(dataRoot, owner.userId)
        : serverKnowledgeTarget(dataRoot);
  return getCoreStorageClient(dataRoot).read(
    target,
    auditStorageOperations.ops.list,
    { dbKey: target.dbKey, caller: CORE_CALLER, tellSourceIds },
    { signal }
  );
}

/** A disposition on a Server Knowledge Source belongs beside its capture. */
export async function recordServerKnowledgeAuditEvent(dataRoot: string, input: AuditEventInput) {
  return recordStandalone(dataRoot, serverKnowledgeTarget(dataRoot), prepareAuditEvent(input));
}

/** Records one standalone server audit event in the Core database. */
export async function recordServerAuditEvent(
  dataRoot: string,
  input: AuditEventInput
): Promise<AuditEvent> {
  assertNotebookAuditScope(input.notebookAdmission, { kind: 'server' });
  return await recordStandalone(dataRoot, coreTarget(dataRoot), prepareAuditEvent(input));
}

/**
 * Records one standalone server audit event at most once for an idempotent sign-out or retry.
 *
 * Skips insertion atomically inside the Core write transaction when an event with the same
 * deterministic id exists, or a succeeded event with an allocated id of an earlier release for the
 * same action and resource since `since`.
 */
export async function recordServerAuditEventOnce(
  dataRoot: string,
  input: AuditEventInput,
  deduplicate: { readonly action: string; readonly resource: string; readonly since: string }
): Promise<AuditEvent> {
  assertNotebookAuditScope(input.notebookAdmission, { kind: 'server' });
  return await recordStandalone(
    dataRoot,
    coreTarget(dataRoot),
    prepareAuditEvent(input),
    deduplicate
  );
}

/** Records a server Audit event once per `(action, resource)` inside one Core transaction. */
export async function recordServerAuditEventOnceForResource(
  dataRoot: string,
  input: AuditEventInput & { readonly resource: string }
): Promise<{ readonly recorded: boolean; readonly event: AuditEvent }> {
  assertNotebookAuditScope(input.notebookAdmission, { kind: 'server' });
  const event = prepareAuditEvent(input);
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    auditStorageOperations.ops.recordOnceForResource,
    { dbKey: 'core', event }
  );
  return { recorded: value.recorded, event };
}

/** Reads the newest succeeded server Audit timestamp for an action (and optional exact resource). */
export async function readLastServerAuditTimestampOffMain(
  dataRoot: string,
  action: string,
  options?: { readonly resource?: string | undefined; readonly signal?: AbortSignal | undefined }
): Promise<string | null> {
  return await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    auditStorageOperations.ops.lastActionTimestamp,
    { action, ...(options?.resource ? { resource: options.resource } : {}) },
    { signal: options?.signal }
  );
}

/** Records one standalone audit event in its Workspace database. */
export async function recordWorkspaceAuditEvent(
  dataRoot: string,
  input: AuditEventInput & { readonly workspaceId: string }
): Promise<AuditEvent> {
  const { workspaceId } = input;
  assertNotebookAuditScope(input.notebookAdmission, { kind: 'workspace', workspaceId });
  return await recordStandalone(
    dataRoot,
    await workspaceTarget(dataRoot, workspaceId),
    prepareAuditEvent(input)
  );
}

/** Records one standalone audit event in a User's private database. */
export async function recordUserAuditEvent(
  dataRoot: string,
  userId: string,
  input: Omit<AuditEventInput, 'workspaceId'>
): Promise<AuditEvent> {
  assertNotebookAuditScope(input.notebookAdmission, { kind: 'user', userId });
  return await recordStandalone(dataRoot, userTarget(dataRoot, userId), prepareAuditEvent(input));
}

const SERVER_KNOWLEDGE_DAMAGE_CODES = new Set<ControlStoreWorkerError['code']>([
  'integrity',
  'owner-missing',
  'owner-unsupported',
  'owner-recovery-required',
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
]);

/**
 * Reads from the Server Knowledge Audit store when it exists, creating nothing when never created.
 * Converts only storage damage and loss to `recovery_required`; transient busy, unavailable, and
 * full-disk errors propagate unchanged.
 */
async function readServerKnowledgeAuditOrAbsent<T>(
  work: () => Promise<T>,
  whenAbsent: T
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ControlStoreWorkerError) {
      if (error.code === 'not-open') return whenAbsent;
      if (SERVER_KNOWLEDGE_DAMAGE_CODES.has(error.code)) {
        throw new OperationError(
          'recovery_required',
          'Server Knowledge audit store requires recovery.',
          503,
          { cause: error }
        );
      }
    }
    throw error;
  }
}

/** Lists server audit events (merged with Server Knowledge when present), or the Core-owned events of one Workspace. */
export async function listServerAuditEvents(
  dataRoot: string,
  caller: StorageCaller,
  workspaceId?: string
): Promise<KernelAuditEvent[]> {
  const client = getCoreStorageClient(dataRoot);
  const coreEvents = await client.read(coreTarget(dataRoot), auditStorageOperations.ops.list, {
    dbKey: 'core',
    workspaceId,
    caller,
  });
  if (workspaceId !== undefined) return coreEvents;
  const skTarget = serverKnowledgeTarget(dataRoot);
  const skEvents = await readServerKnowledgeAuditOrAbsent(
    () =>
      client.read(skTarget, auditStorageOperations.ops.list, {
        dbKey: skTarget.dbKey,
        caller,
      }),
    []
  );
  if (skEvents.length === 0) return coreEvents;
  const seen = new Set<string>();
  return [...coreEvents, ...skEvents]
    .sort(
      (one, other) =>
        compareCodeUnits(one.createdAt ?? '', other.createdAt ?? '') ||
        compareCodeUnits(one.id, other.id)
    )
    .filter((event) => {
      if (seen.has(event.id)) return false;
      seen.add(event.id);
      return true;
    });
}

/** Lists the audit events that one Workspace database owns; this is the portable set. */
export async function listWorkspaceAuditEvents(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller
): Promise<KernelAuditEvent[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(target, auditStorageOperations.ops.list, {
    dbKey: target.dbKey,
    workspaceId,
    caller,
  });
}

/** Keeps the newest page of two newest-first pages. An id that is in both is kept once. */
function mergeAuditPages(left: AuditPage, right: AuditPage, limit: number): AuditPage {
  const seen = new Set<string>();
  const merged = [...left.events, ...right.events]
    .sort(
      (one, other) =>
        compareCodeUnits(other.createdAt ?? '', one.createdAt ?? '') ||
        compareCodeUnits(other.id, one.id)
    )
    .filter((event) => {
      if (seen.has(event.id)) return false;
      seen.add(event.id);
      return true;
    });
  const events = merged.slice(0, limit);
  const serverIds = new Set(right.events.map((event) => event.id));
  const retained = new Set(events.map((event) => event.id).filter((id) => !serverIds.has(id)));
  return {
    events,
    more: left.more || right.more || merged.length > events.length,
    ...(left.actionLinks
      ? { actionLinks: left.actionLinks.filter((link) => retained.has(link.eventId)) }
      : {}),
  };
}

/**
 * Reads one page of the audit of one Workspace, including the server events that name it, or of
 * the server alone when `workspaceId` is null.
 */
export async function readAuditPage(
  dataRoot: string,
  workspaceId: string | null,
  caller: StorageCaller,
  request: AuditPageRequest,
  workspacePage: StorageReadOperationToken<
    string,
    'History',
    'workspace',
    WorkspaceAuditPageRequest,
    AuditPage
  >
): Promise<AuditPage> {
  const client = getCoreStorageClient(dataRoot);
  if (workspaceId === null) {
    const target = coreTarget(dataRoot);
    const corePage = await client.read(target, auditStorageOperations.ops.page, {
      ...request,
      dbKey: target.dbKey,
      workspaceId,
      caller,
    });
    const skTarget = serverKnowledgeTarget(dataRoot);
    const skPage = await readServerKnowledgeAuditOrAbsent(
      () =>
        client.read(skTarget, auditStorageOperations.ops.page, {
          ...request,
          dbKey: skTarget.dbKey,
          workspaceId,
          caller,
        }),
      { events: [], more: false }
    );
    if (skPage.events.length === 0 && !skPage.more) return corePage;
    return mergeAuditPages(corePage, skPage, request.limit ?? Number.POSITIVE_INFINITY);
  }
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const workspace = await client.read(target, workspacePage, {
    ...request,
    owner: { kind: 'workspace', workspaceId },
    caller,
  });
  const server = await client.read(
    coreTarget(dataRoot),
    auditStorageOperations.ops.pageOfWorkspace,
    {
      ...request,
      dbKey: 'core',
      workspaceId,
      caller,
    }
  );
  return mergeAuditPages(workspace, server, request.limit ?? Number.POSITIVE_INFINITY);
}

/** Projects the frozen retained Audit core after validating its independent format marker. */
export function auditEventFromRow(row: unknown): KernelAuditEvent {
  return readAuditEventRowV1(row);
}

/** Projects a native Audit event into the settled App read shape. */
export function projectPublicAuditEvent({
  kernelEvidence: _evidence,
  supplyPublication: _supplyPublication,
  ...event
}: KernelAuditEvent): AuditEvent {
  return event;
}

/**
 * Fails closed when an attempted audit value contains obvious raw sensitive or payload fields.
 *
 * @param value Value to inspect recursively.
 */
function assertNoUnsafeAuditValue(value: unknown): void {
  const {
    policyInvocation,
    policyWriteOutcome,
    authentication,
    kernelEvidence,
    supplyPublication,
    ...ordinary
  } = value as Record<string, unknown>;
  // The closed typed payload admits credential kind, never credential material or arbitrary bodies.
  if (policyInvocation !== undefined) PolicyInvocationV1Schema.parse(policyInvocation);
  if (policyWriteOutcome !== undefined) PolicyWriteOutcomeV1Schema.parse(policyWriteOutcome);
  if (authentication !== undefined) AuditAuthenticationSchema.parse(authentication);
  if (kernelEvidence !== undefined) KernelAuditEvidenceSchema.parse(kernelEvidence);
  if (supplyPublication !== undefined) SupplyPublicationEvidenceV1Schema.parse(supplyPublication);
  if (findUnsafeAuditKey(ordinary)) {
    throw new Error('Audit event values must be redacted before recording.');
  }
}

/**
 * Keeps only protocol-valid request ids for audit rows.
 *
 * @param requestId Candidate request id.
 * @returns UUID request id, otherwise null.
 */
function protocolRequestIdOrNull(requestId: string | null | undefined): string | null {
  return RequestIdSchema.safeParse(requestId).data ?? null;
}

/**
 * Finds an unsafe field name in a would-be audit value.
 *
 * @param value Value to inspect recursively.
 * @returns Unsafe key when present.
 */
function findUnsafeAuditKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  for (const [key, nested] of Object.entries(value)) {
    if (/(prompt|argument|result|secret|token|credential|password|cache[_-]?key)/i.test(key)) {
      return key;
    }

    const nestedKey = findUnsafeAuditKey(nested);

    if (nestedKey) {
      return nestedKey;
    }
  }

  return null;
}
