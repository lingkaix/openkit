import { isDeepStrictEqual } from 'node:util';
import type { AutomationHiddenRecord } from '@openkit/app-api-schemas';
import {
  type AuditEvent,
  allocateEntityId,
  type DelegatedBy,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type CreateAutomationRequest,
  CreateAutomationRequestSchema,
  type UpdateAutomationRequest,
  UpdateAutomationRequestSchema,
} from '@openkit/protocol/retained';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import {
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
  presentControlFacts,
} from '../auth/identity-tx.js';
import { readActiveTurnRow, readThreadRow, readTurnRow } from '../history/history-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  readActiveMemberRevision,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import {
  nextRecurringNominal,
  recurringNominalMatches,
  recurringPrefixThrough,
} from './recurring-cadence.js';
import {
  decideOccurrenceAdmission,
  type ExpiredOccurrenceRange,
  ExpiredOccurrenceRangeSchema,
  matchesOccurrence,
  type OccurrenceAdmissionDecision,
  type OccurrenceRefusalReason,
  occurrenceIdentity,
  RECURRING_DEADLINE_MS,
  type RecurringOccurrence,
  readRecurringOccurrence,
  readRecurringSchedule,
  type Schedule,
} from './recurring-records.js';
import type { CoreSchedulerQueueEntry } from './scheduler-records.js';
import { readSchedulerAdmissionForOccurrenceInTx } from './scheduler-storage-ops.js';

/** Narrowed admitted person caller after live Workspace membership or administrator verification. */
export type UserStorageCaller = Extract<StorageCaller, { readonly kind: 'user' }>;

/** Schedule returned by storage reads and writes, redacted when an administrator cannot read a limited shared Thread. */
export type VisibleSchedule =
  | (Schedule & {
      readonly runsForUserId: string | null;
      readonly detailsHidden?: false | undefined;
    })
  | AutomationHiddenRecord;

/** Active run actor for one schedule: uses the active starter (`authorization.userId`) when active, else the author. */
export function activeScheduleActor(schedule: Schedule): Schedule['actor'] {
  return schedule.authorization
    ? { kind: 'automation', id: schedule.id, responsibleUserId: schedule.authorization.userId }
    : schedule.actor;
}

/** Projects a schedule for its caller, omitting hidden Thread and instruction fields for unreadable limited Threads. */
export function projectScheduleForCaller(
  schedule: Schedule,
  visibility: 'open' | 'limited-admin'
): VisibleSchedule {
  const runsForUserId =
    schedule.status === 'active' && schedule.authorization ? schedule.authorization.userId : null;
  if (visibility === 'limited-admin') {
    return {
      id: schedule.id,
      workspaceId: schedule.workspaceId,
      ...(schedule.intervalSeconds !== undefined
        ? { intervalSeconds: schedule.intervalSeconds }
        : {}),
      ...(schedule.monthlyUtc !== undefined ? { monthlyUtc: schedule.monthlyUtc } : {}),
      responsibleUserId: schedule.responsibleUserId,
      runsForUserId,
      status: schedule.status,
      revision: schedule.revision,
      nextScheduledAt: schedule.nextScheduledAt,
      greatestAccountedScheduledAt: schedule.greatestAccountedScheduledAt,
      createdAt: schedule.createdAt,
      updatedAt: schedule.updatedAt,
      deletedAt: schedule.deletedAt,
      detailsHidden: true,
    };
  }
  return { ...schedule, runsForUserId };
}

/** Raised when an Automation definition edit conflicts with current state or revision. */
export class AutomationMutationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AutomationMutationError';
  }
}

/** Raised when a requested Automation schedule does not exist in its admitted Workspace. */
export class AutomationRecordNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AutomationRecordNotFoundError';
  }
}

/** Definition mutation variants persisted in `recurring_schedules`. */
export type AutomationDefinitionMutation =
  | { readonly action: 'create'; readonly id: string; readonly input: CreateAutomationRequest }
  | { readonly action: 'update'; readonly id: string; readonly input: UpdateAutomationRequest }
  | { readonly action: 'delete'; readonly id: string };

/** One history entry projected for `automation.history` from one atomic Workspace+Core view. */
export type AutomationHistoryEntry =
  | {
      readonly kind: 'occurrence';
      readonly record: RecurringOccurrence;
      readonly turnPublished: boolean;
      /** Matched scheduler admission entry (null when absent, foreign, or ambiguous). */
      readonly reservation: CoreSchedulerQueueEntry | null;
      /** Authoritative admission decision computed by `decideOccurrenceAdmission`. */
      readonly decision: OccurrenceAdmissionDecision;
    }
  | {
      readonly kind: 'expired-range';
      readonly record: ExpiredOccurrenceRange;
    };

/** Active Workspace registry row read off-Main for schedule scanning and authorized listing. */
export interface ActiveWorkspaceSelection {
  readonly workspaceId: string;
  readonly generation: number | null;
}

interface WorkspaceScopedPayload {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
}

interface LineagePayload extends WorkspaceScopedPayload {
  readonly id: string;
}

interface GetSchedulePayload extends WorkspaceScopedPayload {
  readonly id: string;
}

interface ScheduleRow {
  readonly schemaVersion: number;
  readonly record_json: string;
  readonly threadId: string | null;
  readonly responsibleUserId: string;
}

const SELECT_SCHEDULE = `
  SELECT schema_version AS schemaVersion, record_json, responsible_user_id AS responsibleUserId,
    CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.threadId') END AS threadId
  FROM recurring_schedules`;

/** Entries that one read of the history takes from storage at once. */
const HISTORY_STEP = 128;

interface HistoryRow {
  readonly id: string;
  readonly kind: string;
  readonly scheduled_at: number;
  readonly schemaVersion: number;
  readonly record_json: string;
  readonly threadId: string | null;
}

interface HistoryPayload extends WorkspaceScopedPayload {
  readonly id: string;
  readonly limit: number;
  readonly before?: number | undefined;
}

interface FindOccurrencePayload extends WorkspaceScopedPayload {
  readonly key:
    | { readonly queueEntryId: string }
    | { readonly scheduleId: string; readonly eventKey: string };
}

interface DefineSchedulePayload extends WorkspaceScopedPayload {
  readonly timestamp: string;
  readonly mutation: AutomationDefinitionMutation;
  readonly authentication?: AuditEvent['authentication'] | undefined;
  readonly credential?: Actor | undefined;
}

interface AuthorizedScheduleWriter extends UserStorageCaller {
  readonly isActiveMember: boolean;
}

interface ScanPayload extends WorkspaceScopedPayload {
  readonly generation: number;
  readonly timestamp: string;
  readonly after?: { readonly at: number; readonly id: string } | undefined;
}

interface RecordEventPayload extends WorkspaceScopedPayload {
  readonly generation: number;
  readonly scheduleId: string;
  readonly eventKey: string;
  readonly sourceTurnId: string;
  readonly queueEntryId: string;
  readonly threadId: string;
  readonly prompt: string;
  readonly timestamp: string;
}

type RefusalCheckMode = 'pre_enqueue' | 'reservation_closed' | 'policy_denied';

interface RecordRefusalPayload extends WorkspaceScopedPayload {
  readonly queueEntryId: string;
  readonly check?: RefusalCheckMode | undefined;
}

interface IsActiveMemberPayload extends WorkspaceScopedPayload {
  readonly userId: string;
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  check: string
): void {
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== 'string' || !allowed.has(key)) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Execution',
        check,
        stage: 'validate',
      });
    }
  }
}

const DEFINE_ENVELOPE_KEYS = new Set([
  'workspaceId',
  'caller',
  'timestamp',
  'mutation',
  'authentication',
  'credential',
]);
const DEFINE_MUTATION_WITH_INPUT_KEYS = new Set(['action', 'id', 'input']);
const DEFINE_DELETE_MUTATION_KEYS = new Set(['action', 'id']);
const SCAN_ENVELOPE_KEYS = new Set(['workspaceId', 'caller', 'generation', 'timestamp', 'after']);
const EVENT_ENVELOPE_KEYS = new Set([
  'workspaceId',
  'caller',
  'generation',
  'scheduleId',
  'eventKey',
  'sourceTurnId',
  'queueEntryId',
  'threadId',
  'prompt',
  'timestamp',
]);
const REFUSAL_ENVELOPE_KEYS = new Set(['workspaceId', 'caller', 'queueEntryId', 'check']);
const VALID_REFUSAL_CHECKS = new Set<RefusalCheckMode>([
  'pre_enqueue',
  'reservation_closed',
  'policy_denied',
]);
const FORBIDDEN_AUTH_METADATA_KEYS = new Set([
  'userId',
  'actor',
  'responsibleUserId',
  'authorization',
]);

function authorizeCoreOnly(caller: StorageCaller): StorageAuthorityDecision<StorageCaller> {
  if (caller.kind !== 'core') {
    return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  return { allowed: true, grant: CORE_CALLER };
}

function scheduleHasAuthoritativeBindingInTx(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  schedule: Schedule
): boolean {
  if (schedule.status !== 'active' || schedule.authorization === null) return false;
  if (
    schedule.actor.kind !== 'automation' ||
    schedule.actor.id !== schedule.id ||
    schedule.actor.responsibleUserId !== schedule.responsibleUserId
  ) {
    return false;
  }
  if (schedule.authorization.revision !== schedule.revision) {
    return false;
  }
  const starterUserId = schedule.authorization.userId;
  if (!isCanonicalUserActiveInTx(coreTx, starterUserId)) {
    return false;
  }
  return readActiveMemberRevision(tx, workspaceId, starterUserId) !== null;
}

function parseWorkspaceScope(
  payload: unknown,
  check: string
): WorkspaceScopedPayload & {
  readonly raw: Record<string, unknown>;
} {
  const raw = assertObject(payload, check);
  return {
    workspaceId: assertNonEmptyString(raw.workspaceId, `${check}.workspaceId`),
    caller: parseStorageCaller(raw.caller),
    raw,
  };
}

interface ScheduleThreadAccess {
  readonly visibility: 'open' | 'limited-admin' | 'denied';
  readonly isShared: boolean;
}

/**
 * Classifies one schedule's Thread for its caller.
 *
 * A private or missing Thread stays under existing private-Thread visibility. A shared Thread that a
 * resource Policy closes to a deployment administrator (when Workspace Policy itself is readable)
 * yields `limited-admin` so the administrator can manage the schedule without reading Thread text.
 */
function classifierOfScheduleThreads(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller
): (threadId: string | null, responsibleUserId: string) => ScheduleThreadAccess {
  const owner = { kind: 'workspace' as const, workspaceId };
  const answers = new Map<string, ScheduleThreadAccess>();
  return (threadId, responsibleUserId) => {
    if (caller.kind === 'core') return { visibility: 'open', isShared: true };
    const key = JSON.stringify([threadId, responsibleUserId]);
    let answer = answers.get(key);
    if (answer === undefined) {
      const existing =
        threadId === null ? null : (readThreadRow(tx, owner, threadId)?.thread ?? null);
      if (!existing || existing.visibility === 'private') {
        const thread = existing ?? {
          id: threadId ?? '',
          owner,
          visibility: 'private',
          privateOwnerUserId: responsibleUserId,
        };
        answer = {
          visibility: mayReadThreadRecord(thread, caller) ? 'open' : 'denied',
          isShared: false,
        };
      } else if (caller.closed?.workspaceIds.includes(workspaceId)) {
        answer = { visibility: 'denied', isShared: true };
      } else if (mayReadThreadRecord(existing, caller)) {
        answer = { visibility: 'open', isShared: true };
      } else if (caller.isDeploymentAdministrator) {
        answer = { visibility: 'limited-admin', isShared: true };
      } else {
        answer = { visibility: 'denied', isShared: true };
      }
      answers.set(key, answer);
    }
    return answer;
  };
}

/** Whether the Thread of one schedule or run, named by its id and the responsible person, is readable. */
type MayReadScheduleThread = (threadId: string | null, responsibleUserId: string) => boolean;

/**
 * Says for each Thread whether a caller may read the schedules and runs that belong to it.
 *
 * A Thread without a record counts as a private Thread of the person responsible for the schedule, so
 * that person and an administrator can still end the schedule.
 */
function readerOfScheduleThreads(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller
): MayReadScheduleThread {
  const classify = classifierOfScheduleThreads(tx, workspaceId, caller);
  return (threadId, responsibleUserId) =>
    classify(threadId, responsibleUserId).visibility === 'open';
}

/** The answer for a schedule of an unreadable Thread. Admission gives it for an unknown schedule too. */
function unknownSchedule(): StorageOperationRefusalError {
  return new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
    owner: 'Execution',
    check: 'schedule-thread',
    stage: 'execute',
  });
}

/** Reads one schedule. An unreadable one is refused before its record is decoded, also a damaged one. */
function readScheduleRow(
  tx: StorageReadTx,
  workspaceId: string,
  id: string,
  mayRead: MayReadScheduleThread
): Schedule | null {
  const row = tx.get<ScheduleRow>(
    `${SELECT_SCHEDULE} WHERE id = ? AND workspace_id = ?`,
    id,
    workspaceId
  );
  if (!row) return null;
  if (!mayRead(row.threadId, row.responsibleUserId)) throw unknownSchedule();
  return readRetainedV1(row, () => readRecurringSchedule(row.record_json));
}

function writeScheduleRow(tx: StorageWriteTx, schedule: Schedule, isInsert: boolean): void {
  const envelope = writeRetainedV1(schedule);
  const recordJson = JSON.stringify(schedule);
  const nextScheduledMs =
    schedule.nextScheduledAt === null ? null : Date.parse(schedule.nextScheduledAt);
  if (isInsert) {
    tx.run(
      `INSERT INTO recurring_schedules (
         id, workspace_id, responsible_user_id, status, revision,
         next_scheduled_at, record_json, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      schedule.id,
      schedule.workspaceId,
      schedule.responsibleUserId,
      schedule.status,
      schedule.revision,
      nextScheduledMs,
      recordJson,
      envelope.schemaVersion
    );
    return;
  }
  tx.run(
    `UPDATE recurring_schedules
     SET status = ?, revision = ?, next_scheduled_at = ?, record_json = ?, schema_version = ?
     WHERE id = ? AND workspace_id = ?`,
    schedule.status,
    schedule.revision,
    nextScheduledMs,
    recordJson,
    envelope.schemaVersion,
    schedule.id,
    schedule.workspaceId
  );
}

/** An Automation that a restore brings back does not run before a person turns it on. (A-STO-22) */
export function pauseRestoredAutomations(tx: StorageWriteTx, now: string): number {
  let paused = 0;
  for (const { record_json } of tx.all<{ readonly record_json: string }>(
    "SELECT record_json FROM recurring_schedules WHERE status = 'active'"
  )) {
    const schedule = readRecurringSchedule(record_json);
    writeScheduleRow(
      tx,
      {
        ...schedule,
        status: 'paused',
        authorization: null,
        nextScheduledAt: null,
        revision: schedule.revision + 1,
        updatedAt: now,
      },
      false
    );
    paused += 1;
  }
  return paused;
}

interface LoadedOccurrenceRow {
  readonly occurrence: RecurringOccurrence;
  readonly rawRecord: Record<string, unknown>;
}

function readOccurrenceRowByKey(
  tx: StorageReadTx,
  workspaceId: string,
  key: FindOccurrencePayload['key']
): LoadedOccurrenceRow | null {
  const row =
    'queueEntryId' in key
      ? tx.get<{ readonly schemaVersion: number; readonly record_json: string }>(
          `SELECT schema_version AS schemaVersion, record_json
           FROM recurring_occurrences
           WHERE queue_entry_id = ?`,
          key.queueEntryId
        )
      : tx.get<{ readonly schemaVersion: number; readonly record_json: string }>(
          `SELECT schema_version AS schemaVersion, record_json
           FROM recurring_occurrences
           WHERE schedule_id = ? AND occurrence_key = ?`,
          key.scheduleId,
          JSON.stringify(['event', key.eventKey])
        );
  if (!row) return null;
  const rawRecord = JSON.parse(row.record_json) as Record<string, unknown>;
  const record = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
  if (
    record.workspaceId !== workspaceId ||
    ('eventKey' in key &&
      (record.source.kind !== 'event' ||
        record.source.eventKey !== key.eventKey ||
        record.scheduleId !== key.scheduleId))
  ) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'occurrence-scope',
      stage: 'execute',
    });
  }
  return { occurrence: record, rawRecord };
}

function readOccurrenceByKey(
  tx: StorageReadTx,
  workspaceId: string,
  key: FindOccurrencePayload['key']
): RecurringOccurrence | null {
  return readOccurrenceRowByKey(tx, workspaceId, key)?.occurrence ?? null;
}

function evaluateStoredOccurrenceInTx(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  occurrence: RecurringOccurrence
): {
  readonly reservation: CoreSchedulerQueueEntry | null;
  readonly reservationAmbiguous: boolean;
  readonly turn: ReturnType<typeof readTurnRow>;
  readonly decision: OccurrenceAdmissionDecision;
} {
  const lookup = readSchedulerAdmissionForOccurrenceInTx(coreTx, {
    queueEntryId: occurrence.queueEntryId,
    turnId: occurrence.turnId,
  });
  const reservation = lookup.kind === 'one' ? lookup.entry : null;
  const reservationAmbiguous = lookup.kind === 'ambiguous';
  const turn = readTurnRow(tx, { kind: 'workspace', workspaceId }, occurrence.turnId);
  const decision = decideOccurrenceAdmission({
    occurrence,
    reservation,
    reservationAmbiguous,
    turn: turn?.turn ?? null,
  });
  return { reservation, reservationAmbiguous, turn, decision };
}

function commitWriteOnceOutcomeInTx(
  tx: StorageWriteTx,
  loaded: LoadedOccurrenceRow,
  outcome: NonNullable<RecurringOccurrence['outcome']>
): RecurringOccurrence {
  const updatedRaw: Record<string, unknown> = {
    ...loaded.rawRecord,
    outcome,
  };
  const updatedJson = JSON.stringify(updatedRaw);
  readRecurringOccurrence(updatedJson);
  const env = writeRetainedV1(updatedRaw);
  const changed = tx.run(
    `UPDATE recurring_occurrences
     SET record_json = ?, schema_version = ?
     WHERE id = ? AND queue_entry_id = ? AND outcome IS NULL`,
    updatedJson,
    env.schemaVersion,
    loaded.occurrence.id,
    loaded.occurrence.queueEntryId
  );
  if (changed.changes !== 1) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'occurrence-guard-cas',
      stage: 'execute',
    });
  }
  const readBack = readOccurrenceRowByKey(tx, loaded.occurrence.workspaceId, {
    queueEntryId: loaded.occurrence.queueEntryId,
  });
  if (!readBack || !isDeepStrictEqual(readBack.occurrence.outcome, outcome)) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'occurrence-guard-readback',
      stage: 'execute',
    });
  }
  return readBack.occurrence;
}

/** Computes `delegatedBy` for an Automation occurrence from its verified schedule or source poll Turn. */
export function occurrenceDelegatedByInTx(
  tx: StorageReadTx,
  workspaceId: string,
  occurrence: RecurringOccurrence
): DelegatedBy | undefined {
  if (occurrence.source.kind === 'slot') {
    return resolveDelegatedBy({ kind: 'direct', actor: occurrence.snapshot.actor });
  }
  const pollTurn = readTurnRow(
    tx,
    { kind: 'workspace', workspaceId },
    occurrence.source.sourceTurnId
  )?.turn;
  if (!pollTurn?.agentId) return undefined;
  const pollWorkerActor = {
    kind: 'agent' as const,
    id: pollTurn.agentId,
    responsibleUserId: occurrence.snapshot.actor.responsibleUserId,
  };
  const pollWorkerDelegatedBy = resolveDelegatedBy({
    kind: 'handover',
    actor: pollWorkerActor,
    previousActor: pollTurn.triggerActor,
    previousDelegatedBy: pollTurn.delegatedBy,
  });
  return resolveDelegatedBy({
    kind: 'handover',
    actor: occurrence.snapshot.actor,
    previousActor: pollWorkerActor,
    previousDelegatedBy: pollWorkerDelegatedBy,
  });
}

/**
 * Execution's single write-once guarded acceptance update, called inside History's
 * `history.turn.create-for-automation` Workspace transaction right after creating/re-reading the
 * canonical Queued Turn. Any guard failure throws and rolls back the entire transaction.
 */
export function recordOccurrenceAcceptanceInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly queueEntryId: string;
    readonly now: string;
  }
): RecurringOccurrence {
  const loaded = readOccurrenceRowByKey(tx, input.workspaceId, {
    queueEntryId: input.queueEntryId,
  });
  if (!loaded) {
    throw new StorageOperationRefusalError('automation_not_found', {
      owner: 'Execution',
      check: 'acceptance-occurrence',
      stage: 'execute',
    });
  }
  const { decision } = evaluateStoredOccurrenceInTx(
    tx,
    coreTx,
    input.workspaceId,
    loaded.occurrence
  );
  if (decision.kind !== 'accepted') {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check:
        decision.kind === 'undecided'
          ? `acceptance-${decision.reason}`
          : `acceptance-proved-${decision.kind}`,
      stage: 'execute',
    });
  }
  if (loaded.occurrence.outcome !== null) {
    return loaded.occurrence;
  }
  const outcome: NonNullable<RecurringOccurrence['outcome']> = {
    kind: 'accepted',
    at: input.now,
  };
  const settled = commitWriteOnceOutcomeInTx(tx, loaded, outcome);
  const delegatedBy = occurrenceDelegatedByInTx(tx, input.workspaceId, settled);
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: input.workspaceId,
      threadId: settled.snapshot.threadId,
      turnId: settled.turnId,
      requestId: settled.requestId,
      actor: settled.snapshot.actor,
      ...(delegatedBy === undefined ? {} : { delegatedBy }),
      category: 'system',
      action: 'automation.admission.accepted',
      resource: `automation-occurrence:${settled.id}`,
      resourceRevision: settled.definitionRevision,
      outcome: 'succeeded',
      severity: 'info',
      summary: `Automation ${settled.scheduleId} occurrence ${settled.id} accepted.`,
      now: new Date(input.now),
    })
  );
  return settled;
}

function readSlotOccurrenceByTurnIdInTx(
  tx: StorageReadTx,
  workspaceId: string,
  scheduleId: string,
  turnId: string
): RecurringOccurrence | null {
  const rows = tx.all<{ readonly schemaVersion: number; readonly record_json: string }>(
    `SELECT schema_version AS schemaVersion, record_json
     FROM recurring_occurrences
     WHERE schedule_id = ? AND kind = 'slot' AND json_extract(record_json, '$.turnId') = ?
     LIMIT 2`,
    scheduleId,
    turnId
  );
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  const record = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
  if (
    record.workspaceId !== workspaceId ||
    record.scheduleId !== scheduleId ||
    record.source.kind !== 'slot' ||
    record.turnId !== turnId
  ) {
    return null;
  }
  return record;
}

function derivePreEnqueueRefusalReasonInTx(
  tx: StorageReadTx,
  coreTx: StorageReadTx,
  workspaceId: string,
  occurrence: RecurringOccurrence
): OccurrenceRefusalReason | null {
  const responsibleUserId = occurrence.snapshot.actor.responsibleUserId;
  if (
    occurrence.initiatedBy !== responsibleUserId ||
    !isCanonicalUserActiveInTx(coreTx, responsibleUserId) ||
    readActiveMemberRevision(tx, workspaceId, responsibleUserId) === null
  ) {
    return 'authority_denied';
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  if (occurrence.source.kind === 'event') {
    const sourcePoll = readSlotOccurrenceByTurnIdInTx(
      tx,
      workspaceId,
      occurrence.scheduleId,
      occurrence.source.sourceTurnId
    );
    if (!sourcePoll) {
      return null;
    }
    const sourceEval = evaluateStoredOccurrenceInTx(tx, coreTx, workspaceId, sourcePoll);
    if (
      sourceEval.reservationAmbiguous ||
      (sourceEval.decision.kind === 'undecided' &&
        sourceEval.decision.state === 'recovery_required')
    ) {
      return null;
    }
    const sourceTurnStatus = sourceEval.turn?.turn.status ?? null;
    const sourceTurnEnded =
      sourceTurnStatus !== null && sourceTurnStatus !== 'pending' && sourceTurnStatus !== 'running';
    const sourceReservationClosed =
      sourceEval.reservation !== null &&
      (sourceEval.reservation.status === 'cancelled' ||
        sourceEval.reservation.status === 'expired' ||
        sourceEval.reservation.status === 'denied');
    if (
      sourcePoll.outcome?.kind === 'refused' ||
      sourceEval.decision.kind === 'refused' ||
      sourceReservationClosed ||
      sourceTurnEnded
    ) {
      return 'admission_failed';
    }
    const childThread = readThreadRow(tx, owner, occurrence.snapshot.threadId);
    if (childThread) {
      if (childThread.thread.status !== 'active') {
        return 'admission_failed';
      }
      if (
        childThread.thread.visibility === 'private' &&
        childThread.thread.privateOwnerUserId !== responsibleUserId
      ) {
        return 'authority_denied';
      }
      if (readActiveTurnRow(tx, owner, occurrence.snapshot.threadId) !== null) {
        return 'thread_busy';
      }
    }
    return null;
  }
  const thread = readThreadRow(tx, owner, occurrence.snapshot.threadId);
  if (!thread || thread.thread.status !== 'active') {
    return 'admission_failed';
  }
  if (
    thread.thread.visibility === 'private' &&
    thread.thread.privateOwnerUserId !== responsibleUserId
  ) {
    return 'authority_denied';
  }
  if (readActiveTurnRow(tx, owner, occurrence.snapshot.threadId) !== null) {
    return 'thread_busy';
  }
  return null;
}

function recordOccurrenceRefusalInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  payload: RecordRefusalPayload,
  now: string
): RecurringOccurrence {
  const loaded = readOccurrenceRowByKey(tx, payload.workspaceId, {
    queueEntryId: payload.queueEntryId,
  });
  if (!loaded) {
    throw new StorageOperationRefusalError('automation_not_found', {
      owner: 'Execution',
      check: 'refusal-occurrence',
      stage: 'execute',
    });
  }
  const { decision } = evaluateStoredOccurrenceInTx(
    tx,
    coreTx,
    payload.workspaceId,
    loaded.occurrence
  );
  if (loaded.occurrence.outcome !== null) {
    if (decision.kind === 'refused') {
      return loaded.occurrence;
    }
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check:
        decision.kind === 'undecided'
          ? `refusal-${decision.reason}`
          : `refusal-contradicts-${decision.kind}`,
      stage: 'execute',
    });
  }

  let reason: OccurrenceRefusalReason | null = null;
  if (decision.kind === 'refused') {
    reason = decision.reason;
  } else if (
    decision.kind === 'undecided' &&
    decision.state === 'eligible' &&
    payload.check !== 'reservation_closed'
  ) {
    reason = derivePreEnqueueRefusalReasonInTx(tx, coreTx, payload.workspaceId, loaded.occurrence);
    if (!reason && payload.check === 'policy_denied') {
      reason = 'authority_denied';
    }
  }
  if (!reason) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check:
        decision.kind === 'undecided' && decision.state !== 'eligible'
          ? `refusal-${decision.reason}`
          : 'refusal-unproved',
      stage: 'execute',
    });
  }

  const outcome: NonNullable<RecurringOccurrence['outcome']> = {
    kind: 'refused',
    at: now,
    reason,
  };
  const settled = commitWriteOnceOutcomeInTx(tx, loaded, outcome);
  const delegatedBy = occurrenceDelegatedByInTx(tx, payload.workspaceId, settled);
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: payload.workspaceId,
      threadId: settled.snapshot.threadId,
      turnId: settled.turnId,
      requestId: settled.requestId,
      actor: settled.snapshot.actor,
      ...(delegatedBy === undefined ? {} : { delegatedBy }),
      category: 'system',
      action: 'automation.admission.refused',
      resource: `automation-occurrence:${settled.id}`,
      resourceRevision: settled.definitionRevision,
      outcome: 'denied',
      severity: 'warning',
      errorCode: reason,
      summary: `Automation ${settled.scheduleId} occurrence ${settled.id} refused: ${reason}.`,
      now: new Date(now),
    })
  );
  return settled;
}

function buildSnapshotFromSchedule(
  schedule: Schedule,
  overrides?: { readonly threadId?: string | undefined; readonly prompt?: string | undefined }
): RecurringOccurrence['snapshot'] {
  return {
    threadId: overrides?.threadId ?? schedule.threadId,
    actor: activeScheduleActor(schedule),
    prompt: overrides?.prompt ?? schedule.prompt,
    ...(schedule.agentId !== undefined ? { agentId: schedule.agentId } : {}),
    ...(schedule.profileId !== undefined ? { profileId: schedule.profileId } : {}),
    ...(schedule.modelId !== undefined ? { modelId: schedule.modelId } : {}),
    ...(schedule.monthlyUtc !== undefined ? { monthlyUtc: schedule.monthlyUtc } : {}),
  };
}

function defineScheduleInTx(
  tx: StorageWriteTx,
  payload: DefineSchedulePayload,
  grant: AuthorizedScheduleWriter
): VisibleSchedule | null {
  const { workspaceId, timestamp, mutation, authentication } = payload;
  const actingUserId = grant.userId;
  const auditActor = { kind: 'user', id: actingUserId } as const;
  const auditNow = Number.isFinite(Date.parse(timestamp)) ? new Date(timestamp) : undefined;
  const owner = { kind: 'workspace' as const, workspaceId };

  if (mutation.action === 'create') {
    const input = CreateAutomationRequestSchema.strict().parse(mutation.input);
    if (input.workspaceId !== workspaceId) {
      throw new StorageOperationRefusalError('automation_conflict', {
        owner: 'Execution',
        check: 'create-workspace-match',
        stage: 'execute',
      });
    }
    const schedule: Schedule = {
      id: mutation.id,
      workspaceId,
      name: input.name,
      threadId: input.threadId,
      ...(input.intervalSeconds !== undefined ? { intervalSeconds: input.intervalSeconds } : {}),
      ...(input.monthlyUtc !== undefined ? { monthlyUtc: input.monthlyUtc } : {}),
      prompt: input.prompt,
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      responsibleUserId: actingUserId,
      actor: { kind: 'automation', id: mutation.id, responsibleUserId: actingUserId },
      status: 'paused',
      revision: 1,
      authorization: null,
      nextScheduledAt: null,
      greatestAccountedScheduledAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    writeScheduleRow(tx, schedule, true);
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId,
        threadId: schedule.threadId,
        actor: auditActor,
        ...(authentication ? { authentication } : {}),
        category: 'system',
        action: 'automation.create',
        resource: `automation:${schedule.id}`,
        resourceRevision: schedule.revision,
        outcome: 'succeeded',
        severity: 'info',
        summary: `Automation ${schedule.id} created in paused state.`,
        ...(auditNow ? { now: auditNow } : {}),
      })
    );
    return projectScheduleForCaller(schedule, 'open');
  }

  const row = tx.get<ScheduleRow>(
    `${SELECT_SCHEDULE} WHERE id = ? AND workspace_id = ?`,
    mutation.id,
    workspaceId
  );
  if (!row) {
    throw new StorageOperationRefusalError('automation_not_found', {
      owner: 'Execution',
      check: 'schedule-present',
      stage: 'execute',
    });
  }
  const classify = classifierOfScheduleThreads(tx, workspaceId, grant);
  const access = classify(row.threadId, row.responsibleUserId);
  const canAuthorDeleteClosed =
    mutation.action === 'delete' && row.responsibleUserId === actingUserId;
  if (
    (!access.isShared && !grant.isActiveMember) ||
    (access.visibility === 'denied' && !canAuthorDeleteClosed)
  ) {
    throw unknownSchedule();
  }
  const existing = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
  if (existing.status === 'deleted') {
    throw new StorageOperationRefusalError('automation_not_found', {
      owner: 'Execution',
      check: 'schedule-present',
      stage: 'execute',
    });
  }

  const isAuthor = actingUserId === existing.responsibleUserId;
  const isAdmin = grant.isDeploymentAdministrator;

  if (mutation.action === 'delete') {
    if (!isAuthor && !isAdmin) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Execution',
        check: 'delete-author-or-admin',
        stage: 'execute',
      });
    }
    const deleted: Schedule = {
      ...existing,
      status: 'deleted',
      revision: existing.revision + 1,
      authorization: null,
      nextScheduledAt: null,
      updatedAt: timestamp,
      deletedAt: timestamp,
    };
    writeScheduleRow(tx, deleted, false);
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId,
        threadId: deleted.threadId,
        actor: auditActor,
        ...(authentication ? { authentication } : {}),
        category: 'system',
        action: 'automation.delete',
        resource: `automation:${deleted.id}`,
        resourceRevision: deleted.revision,
        outcome: 'succeeded',
        severity: 'info',
        summary: `Automation ${deleted.id} deleted.`,
        ...(auditNow ? { now: auditNow } : {}),
      })
    );
    return projectScheduleForCaller(
      deleted,
      access.visibility === 'limited-admin' ? 'limited-admin' : 'open'
    );
  }

  const input = UpdateAutomationRequestSchema.strict().parse(mutation.input);
  const timingEdited = input.intervalSeconds !== undefined || input.monthlyUtc !== undefined;
  const detailsEdited =
    input.name !== undefined ||
    input.threadId !== undefined ||
    input.prompt !== undefined ||
    input.agentId !== undefined ||
    input.profileId !== undefined ||
    input.modelId !== undefined;
  const starts = input.status === 'active';
  const edited = timingEdited || detailsEdited || (!starts && input.scheduledAt !== undefined);
  const isPurePause = input.status === 'paused' && !edited;

  if (access.visibility === 'limited-admin') {
    if (starts || detailsEdited || input.scheduledAt !== undefined) {
      throw new StorageOperationRefusalError('automation_limited_thread_forbidden', {
        owner: 'Execution',
        check: 'limited-thread-edit',
        stage: 'execute',
      });
    }
  } else if (!isPurePause && !isAuthor && !(access.isShared && isAdmin)) {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Execution',
      check: 'author-or-admin-only',
      stage: 'execute',
    });
  }

  if (input.expectedRevision !== existing.revision) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'expected-revision',
      stage: 'execute',
    });
  }

  // Only the current starter, or the author of a paused schedule, may edit and start together.
  const separateStart =
    edited && (existing.authorization?.userId ?? existing.responsibleUserId) !== actingUserId;
  if (separateStart && starts) {
    throw new StorageOperationRefusalError(
      existing.authorization ? 'automation_running_for_other_person' : 'automation_conflict',
      {
        owner: 'Execution',
        check: 'active-starter-pause-required',
        stage: 'execute',
      }
    );
  }

  const nextRevision = existing.revision + 1;
  const nextStatus =
    separateStart || access.visibility === 'limited-admin'
      ? 'paused'
      : (input.status ?? existing.status);
  const nextInterval = timingEdited ? input.intervalSeconds : existing.intervalSeconds;
  const nextMonthly = timingEdited ? input.monthlyUtc : existing.monthlyUtc;

  const nextAgentId = input.agentId === null ? undefined : (input.agentId ?? existing.agentId);
  const nextProfileId =
    input.profileId === null ? undefined : (input.profileId ?? existing.profileId);
  const nextModelId = input.modelId === null ? undefined : (input.modelId ?? existing.modelId);
  const nextThreadId = input.threadId ?? existing.threadId;

  let nextScheduledAt: string | null = existing.nextScheduledAt;
  let authorization = existing.authorization;

  if (nextStatus === 'paused') {
    nextScheduledAt = null;
    authorization = null;
  } else {
    if (!grant.isActiveMember) {
      throw new StorageOperationRefusalError('automation_member_required_to_start', {
        owner: 'Execution',
        check: 'member-required-to-start',
        stage: 'execute',
      });
    }
    const existingTargetThread = readThreadRow(tx, owner, nextThreadId)?.thread ?? null;
    const targetThread = existingTargetThread ?? {
      id: nextThreadId,
      owner,
      visibility: 'private',
      privateOwnerUserId: existing.responsibleUserId,
    };
    const ordinaryCaller: UserStorageCaller = { ...grant, isDeploymentAdministrator: false };
    if (!mayReadThreadRecord(targetThread, ordinaryCaller)) {
      if (
        existingTargetThread &&
        existingTargetThread.visibility !== 'private' &&
        grant.isDeploymentAdministrator
      ) {
        throw new StorageOperationRefusalError('automation_limited_thread_forbidden', {
          owner: 'Execution',
          check: 'limited-thread-start',
          stage: 'execute',
        });
      }
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'Execution',
        check: 'ordinary-thread-start-required',
        stage: 'execute',
      });
    }
    authorization = {
      userId: starts ? actingUserId : existing.authorization!.userId,
      revision: nextRevision,
    };
    if (input.scheduledAt !== undefined) {
      const scheduledMs = Date.parse(input.scheduledAt);
      if (
        !Number.isFinite(scheduledMs) ||
        !recurringNominalMatches(
          {
            ...(nextInterval !== undefined ? { intervalSeconds: nextInterval } : {}),
            ...(nextMonthly !== undefined ? { monthlyUtc: nextMonthly } : {}),
          },
          scheduledMs
        ) ||
        (existing.greatestAccountedScheduledAt !== null &&
          scheduledMs <= Date.parse(existing.greatestAccountedScheduledAt))
      ) {
        throw new StorageOperationRefusalError('automation_conflict', {
          owner: 'Execution',
          check: 'scheduled-at',
          stage: 'execute',
        });
      }
      nextScheduledAt = new Date(scheduledMs).toISOString();
    } else if (existing.status !== 'active' || timingEdited || nextScheduledAt === null) {
      throw new StorageOperationRefusalError('automation_conflict', {
        owner: 'Execution',
        check: 'resume-requires-scheduled-at',
        stage: 'execute',
      });
    }
  }

  const updated: Schedule = {
    id: existing.id,
    workspaceId: existing.workspaceId,
    name: input.name ?? existing.name,
    threadId: nextThreadId,
    ...(nextInterval !== undefined ? { intervalSeconds: nextInterval } : {}),
    ...(nextMonthly !== undefined ? { monthlyUtc: nextMonthly } : {}),
    prompt: input.prompt ?? existing.prompt,
    ...(nextAgentId !== undefined ? { agentId: nextAgentId } : {}),
    ...(nextProfileId !== undefined ? { profileId: nextProfileId } : {}),
    ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
    responsibleUserId: existing.responsibleUserId,
    actor: existing.actor,
    status: nextStatus,
    revision: nextRevision,
    authorization,
    nextScheduledAt,
    greatestAccountedScheduledAt: existing.greatestAccountedScheduledAt,
    createdAt: existing.createdAt,
    updatedAt: timestamp,
    deletedAt: null,
  };
  writeScheduleRow(tx, updated, false);
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId,
      threadId: updated.threadId,
      actor: auditActor,
      ...(authentication ? { authentication } : {}),
      category: 'system',
      action: 'automation.update',
      resource: `automation:${updated.id}`,
      resourceRevision: updated.revision,
      outcome: 'succeeded',
      severity: 'info',
      summary: `Automation ${updated.id} updated to revision ${updated.revision} (${updated.status}).`,
      ...(auditNow ? { now: auditNow } : {}),
    })
  );
  return projectScheduleForCaller(
    updated,
    access.visibility === 'limited-admin' ? 'limited-admin' : 'open'
  );
}

const SCAN_PAGE_LIMIT = 64;

function scanWorkspaceSchedulesInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  payload: ScanPayload
): {
  readonly occurrences: RecurringOccurrence[];
  readonly next: { readonly at: number; readonly id: string } | null;
} {
  const { workspaceId, generation, timestamp, after } = payload;
  const nowMs = Date.parse(timestamp);
  if (!Number.isFinite(nowMs)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check: 'scan-timestamp',
      stage: 'execute',
    });
  }
  const dueRows = tx.all<{ readonly schemaVersion: number; readonly record_json: string }>(
    `SELECT schema_version AS schemaVersion, record_json
     FROM recurring_schedules
     WHERE workspace_id = ? AND status = 'active'
       AND next_scheduled_at IS NOT NULL AND next_scheduled_at <= ?
     ORDER BY next_scheduled_at, id`,
    workspaceId,
    nowMs
  );

  const expiredCutoffMs = nowMs - RECURRING_DEADLINE_MS;
  for (const row of dueRows) {
    let schedule = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
    if (!schedule.nextScheduledAt || !schedule.authorization) continue;
    let cursorMs: number | null = Date.parse(schedule.nextScheduledAt);
    let greatestMs =
      schedule.greatestAccountedScheduledAt !== null
        ? Date.parse(schedule.greatestAccountedScheduledAt)
        : null;
    const cadence = {
      ...(schedule.intervalSeconds !== undefined
        ? { intervalSeconds: schedule.intervalSeconds }
        : {}),
      ...(schedule.monthlyUtc !== undefined ? { monthlyUtc: schedule.monthlyUtc } : {}),
    };

    // Collapse expired nominal prefix into one bounded range row.
    if (cursorMs <= expiredCutoffMs) {
      const prefix = recurringPrefixThrough(cadence, cursorMs, expiredCutoffMs);
      if (prefix) {
        const firstIso = new Date(cursorMs).toISOString();
        const lastIso = new Date(prefix.last).toISOString();
        const rangeId = allocateEntityId('range');
        const range: ExpiredOccurrenceRange = ExpiredOccurrenceRangeSchema.parse({
          id: rangeId,
          scheduleId: schedule.id,
          workspaceId,
          definitionRevision: schedule.revision,
          ...cadence,
          firstScheduledAt: firstIso,
          lastScheduledAt: lastIso,
          count: prefix.count,
          snapshot: buildSnapshotFromSchedule(schedule),
          reason: 'deadline_elapsed',
          createdAt: timestamp,
          terminalAt: timestamp,
        });
        const rangeKey = JSON.stringify(['range', firstIso]);
        const env = writeRetainedV1(range);
        tx.run(
          `INSERT OR IGNORE INTO recurring_occurrences (
             id, schedule_id, occurrence_key, kind, scheduled_at, record_json, schema_version
           ) VALUES (?, ?, ?, 'range', ?, ?, ?)`,
          range.id,
          schedule.id,
          rangeKey,
          cursorMs,
          JSON.stringify(range),
          env.schemaVersion
        );
        greatestMs = greatestMs === null ? prefix.last : Math.max(greatestMs, prefix.last);
        cursorMs = prefix.next;
      }
    }

    // Check current authoritative binding + live canonical User + live Workspace membership before promoting due slots.
    const authoritative = scheduleHasAuthoritativeBindingInTx(tx, coreTx, workspaceId, schedule);

    // Materialize live due slot occurrences within the admission deadline window.
    let emitted = 0;
    while (cursorMs !== null && cursorMs <= nowMs && emitted < SCAN_PAGE_LIMIT) {
      const scheduledIso = new Date(cursorMs).toISOString();
      const snapshot = buildSnapshotFromSchedule(schedule);
      const source = { kind: 'slot' as const };
      const identity = occurrenceIdentity(
        schedule.id,
        scheduledIso,
        source,
        generation,
        workspaceId,
        snapshot.threadId,
        snapshot.actor
      );
      const occurrence: RecurringOccurrence = {
        id: identity.id,
        scheduleId: schedule.id,
        workspaceId,
        definitionRevision: schedule.revision,
        generation,
        initiatedBy: schedule.authorization.userId,
        scheduledAt: scheduledIso,
        snapshot,
        source,
        requestId: identity.requestId,
        turnId: identity.turnId,
        queueEntryId: identity.queueEntryId,
        inputDigest: sha256Hex(snapshot.prompt),
        createdAt: timestamp,
        outcome: authoritative
          ? null
          : { kind: 'refused', at: timestamp, reason: 'authority_denied' },
      };
      const occKey = JSON.stringify(['slot', scheduledIso]);
      const env = writeRetainedV1(occurrence);
      const inserted = tx.run(
        `INSERT OR IGNORE INTO recurring_occurrences (
           id, schedule_id, occurrence_key, kind, scheduled_at, record_json, schema_version
         ) VALUES (?, ?, ?, 'slot', ?, ?, ?)`,
        occurrence.id,
        schedule.id,
        occKey,
        cursorMs,
        JSON.stringify(occurrence),
        env.schemaVersion
      );
      if (inserted.changes === 0) {
        const existingSlotRow = tx.get<{
          readonly schemaVersion: number;
          readonly record_json: string;
        }>(
          `SELECT schema_version AS schemaVersion, record_json
           FROM recurring_occurrences
           WHERE schedule_id = ? AND occurrence_key = ?`,
          schedule.id,
          occKey
        );
        const existingSlot = existingSlotRow
          ? readRetainedV1(existingSlotRow, () =>
              readRecurringOccurrence(existingSlotRow.record_json)
            )
          : null;
        if (
          !existingSlot ||
          existingSlot.id !== occurrence.id ||
          existingSlot.queueEntryId !== occurrence.queueEntryId
        ) {
          throw new StorageOperationRefusalError('automation_conflict', {
            owner: 'Execution',
            check: 'scan-slot-coverage-collision',
            stage: 'execute',
          });
        }
      } else {
        const delegatedBy = occurrenceDelegatedByInTx(tx, workspaceId, occurrence);
        appendAuditEvent(
          tx,
          prepareAuditEvent({
            workspaceId,
            threadId: occurrence.snapshot.threadId,
            turnId: occurrence.turnId,
            requestId: occurrence.requestId,
            actor: occurrence.snapshot.actor,
            ...(delegatedBy === undefined ? {} : { delegatedBy }),
            category: 'system',
            action: 'automation.fire',
            resource: `automation-occurrence:${occurrence.id}`,
            resourceRevision: schedule.revision,
            outcome: authoritative ? 'succeeded' : 'denied',
            severity: authoritative ? 'info' : 'warning',
            ...(authoritative ? {} : { errorCode: 'authority_denied' }),
            summary: authoritative
              ? `Automation ${schedule.id} fired due slot ${scheduledIso}.`
              : `Automation ${schedule.id} refused due slot ${scheduledIso}: authority denied.`,
            now: new Date(timestamp),
          })
        );
      }
      greatestMs = greatestMs === null ? cursorMs : Math.max(greatestMs, cursorMs);
      cursorMs = nextRecurringNominal(cadence, cursorMs);
      emitted += 1;
    }

    schedule = {
      ...schedule,
      nextScheduledAt: cursorMs === null ? null : new Date(cursorMs).toISOString(),
      greatestAccountedScheduledAt:
        greatestMs === null
          ? schedule.greatestAccountedScheduledAt
          : new Date(greatestMs).toISOString(),
      ...(cursorMs === null ? { status: 'paused' as const, authorization: null } : {}),
    };
    writeScheduleRow(tx, schedule, false);
  }

  const rows = after
    ? tx.all<{
        readonly schemaVersion: number;
        readonly record_json: string;
        readonly scheduled_at: number;
        readonly id: string;
      }>(
        `SELECT schema_version AS schemaVersion, record_json, scheduled_at, id
         FROM recurring_occurrences
         WHERE outcome IS NULL AND kind <> 'range'
           AND (scheduled_at > ? OR (scheduled_at = ? AND id > ?))
         ORDER BY scheduled_at, id
         LIMIT ?`,
        after.at,
        after.at,
        after.id,
        SCAN_PAGE_LIMIT + 1
      )
    : tx.all<{
        readonly schemaVersion: number;
        readonly record_json: string;
        readonly scheduled_at: number;
        readonly id: string;
      }>(
        `SELECT schema_version AS schemaVersion, record_json, scheduled_at, id
         FROM recurring_occurrences
         WHERE outcome IS NULL AND kind <> 'range'
         ORDER BY scheduled_at, id
         LIMIT ?`,
        SCAN_PAGE_LIMIT + 1
      );

  const hasMore = rows.length > SCAN_PAGE_LIMIT;
  const page = hasMore ? rows.slice(0, SCAN_PAGE_LIMIT) : rows;
  const occurrences = page.map((r) =>
    readRetainedV1(r, () => readRecurringOccurrence(r.record_json))
  );
  const last = page[page.length - 1];
  return {
    occurrences,
    next: hasMore && last ? { at: last.scheduled_at, id: last.id } : null,
  };
}

function recordEventOccurrenceInTx(
  tx: StorageWriteTx,
  coreTx: StorageReadTx,
  payload: RecordEventPayload
): RecurringOccurrence {
  const poll = readOccurrenceByKey(tx, payload.workspaceId, {
    queueEntryId: payload.queueEntryId,
  });
  if (
    !poll ||
    poll.workspaceId !== payload.workspaceId ||
    poll.source.kind !== 'slot' ||
    poll.outcome?.kind !== 'accepted' ||
    poll.turnId !== payload.sourceTurnId ||
    poll.scheduleId !== payload.scheduleId ||
    poll.generation !== payload.generation ||
    poll.initiatedBy !== poll.snapshot.actor.responsibleUserId
  ) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'event-poll-match',
      stage: 'execute',
    });
  }
  const pollEval = evaluateStoredOccurrenceInTx(tx, coreTx, payload.workspaceId, poll);
  if (
    pollEval.decision.kind !== 'accepted' ||
    pollEval.reservation?.status !== 'admitted' ||
    pollEval.turn?.turn.status !== 'running'
  ) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'event-poll-admission-check',
      stage: 'execute',
    });
  }

  const schedule = readScheduleRow(tx, payload.workspaceId, payload.scheduleId, () => true);
  if (!schedule || schedule.status !== 'active' || !schedule.authorization) {
    throw new StorageOperationRefusalError('automation_not_found', {
      owner: 'Execution',
      check: 'event-schedule',
      stage: 'execute',
    });
  }
  if (
    schedule.revision !== poll.definitionRevision ||
    schedule.authorization.userId !== poll.initiatedBy ||
    !isDeepStrictEqual(activeScheduleActor(schedule), poll.snapshot.actor)
  ) {
    throw new StorageOperationRefusalError('automation_conflict', {
      owner: 'Execution',
      check: 'event-schedule-binding',
      stage: 'execute',
    });
  }
  if (!scheduleHasAuthoritativeBindingInTx(tx, coreTx, payload.workspaceId, schedule)) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Execution',
      check: 'event-responsible-member',
      stage: 'execute',
    });
  }

  const existing = readOccurrenceByKey(tx, payload.workspaceId, {
    scheduleId: payload.scheduleId,
    eventKey: payload.eventKey,
  });
  if (existing) return existing;

  const source = {
    kind: 'event' as const,
    eventKey: payload.eventKey,
    sourceTurnId: payload.sourceTurnId,
  };
  const snapshot = buildSnapshotFromSchedule(schedule, {
    threadId: payload.threadId,
    prompt: payload.prompt,
  });
  const identity = occurrenceIdentity(
    schedule.id,
    payload.timestamp,
    source,
    payload.generation,
    payload.workspaceId,
    snapshot.threadId,
    snapshot.actor
  );
  const occurrence: RecurringOccurrence = {
    id: identity.id,
    scheduleId: schedule.id,
    workspaceId: payload.workspaceId,
    definitionRevision: schedule.revision,
    generation: payload.generation,
    initiatedBy: schedule.authorization.userId,
    scheduledAt: payload.timestamp,
    snapshot,
    source,
    requestId: identity.requestId,
    turnId: identity.turnId,
    queueEntryId: identity.queueEntryId,
    inputDigest: sha256Hex(snapshot.prompt),
    createdAt: payload.timestamp,
    outcome: null,
  };
  const delegatedBy = occurrenceDelegatedByInTx(tx, payload.workspaceId, occurrence);
  const env = writeRetainedV1(occurrence);
  tx.run(
    `INSERT INTO recurring_occurrences (
       id, schedule_id, occurrence_key, kind, scheduled_at, record_json, schema_version
     ) VALUES (?, ?, ?, 'event', ?, ?, ?)`,
    occurrence.id,
    schedule.id,
    JSON.stringify(['event', payload.eventKey]),
    Date.parse(payload.timestamp),
    JSON.stringify(occurrence),
    env.schemaVersion
  );
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: payload.workspaceId,
      threadId: occurrence.snapshot.threadId,
      turnId: occurrence.turnId,
      requestId: occurrence.requestId,
      actor: occurrence.snapshot.actor,
      ...(delegatedBy === undefined ? {} : { delegatedBy }),
      category: 'system',
      action: 'automation.fire',
      resource: `automation-occurrence:${occurrence.id}`,
      resourceRevision: schedule.revision,
      outcome: 'succeeded',
      severity: 'info',
      summary: `Automation ${schedule.id} fired event ${payload.eventKey}.`,
      now: new Date(payload.timestamp),
    })
  );
  return occurrence;
}

/** Sealed Execution operations for recurring automations. */
export const automationStorageOperations = defineOwnerStorageOperations('Execution', {
  isActiveMember: {
    kind: 'read',
    op: 'execution.automation.is-active-member',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): IsActiveMemberPayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.is-active-member'
      );
      return {
        workspaceId,
        caller,
        userId: assertNonEmptyString(raw.userId, 'userId'),
      };
    },
    bindSubject: (p: IsActiveMemberPayload) => `workspace:${p.workspaceId}`,
    authorize: (_ctx, p: IsActiveMemberPayload) => authorizeCoreOnly(p.caller),
    validateOutput: (value: unknown): boolean => Boolean(value),
    handler: (ctx, p: IsActiveMemberPayload): boolean =>
      isCanonicalUserActiveInTx(ctx.coreTx!, p.userId) &&
      readActiveMemberRevision(ctx.tx, p.workspaceId, p.userId) !== null,
  },

  activeWorkspaces: {
    kind: 'read',
    op: 'execution.automation.active-workspaces',
    families: ['core'],
    validateInput: (payload: unknown): { readonly scope: 'core' } => {
      assertObject(payload, 'execution.automation.active-workspaces');
      return { scope: 'core' };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ActiveWorkspaceSelection[] =>
      value as ActiveWorkspaceSelection[],
    handler: (ctx): ActiveWorkspaceSelection[] =>
      ctx.tx.all<ActiveWorkspaceSelection>(
        `SELECT workspace_id AS workspaceId, active_db_generation AS generation
         FROM workspace_registry
         WHERE status = 'active' AND lifecycle_state = 'active'
         ORDER BY workspace_id`
      ),
  },

  lineage: {
    kind: 'read',
    op: 'execution.automation.lineage',
    families: ['workspace'],
    validateInput: (payload: unknown): LineagePayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.lineage'
      );
      return {
        workspaceId,
        caller,
        id: assertNonEmptyString(raw.id, 'id'),
      };
    },
    bindSubject: (p: LineagePayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: LineagePayload) => authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): { readonly ownerUserId: string | null } =>
      value as { readonly ownerUserId: string | null },
    handler: (ctx, p: LineagePayload): { readonly ownerUserId: string | null } => {
      const row = ctx.tx.get<{ readonly ownerUserId: string }>(
        `SELECT responsible_user_id AS ownerUserId
         FROM recurring_schedules
         WHERE id = ? AND workspace_id = ?`,
        p.id,
        p.workspaceId
      );
      return { ownerUserId: row?.ownerUserId ?? null };
    },
  },

  list: {
    kind: 'read',
    op: 'execution.automation.list',
    families: ['workspace'],
    validateInput: (payload: unknown): WorkspaceScopedPayload => {
      const { workspaceId, caller } = parseWorkspaceScope(payload, 'execution.automation.list');
      return { workspaceId, caller };
    },
    bindSubject: (p: WorkspaceScopedPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: WorkspaceScopedPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): VisibleSchedule[] => value as VisibleSchedule[],
    handler: (ctx, p: WorkspaceScopedPayload): VisibleSchedule[] => {
      const rows = ctx.tx.all<ScheduleRow>(
        `${SELECT_SCHEDULE} WHERE workspace_id = ? AND status != 'deleted' ORDER BY id`,
        p.workspaceId
      );
      const classify = classifierOfScheduleThreads(ctx.tx, p.workspaceId, p.caller);
      // A damaged record fails only the list of a person who may see it.
      const visible: VisibleSchedule[] = [];
      for (const row of rows) {
        const access = classify(row.threadId, row.responsibleUserId);
        if (access.visibility === 'denied') continue;
        const schedule = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
        visible.push(projectScheduleForCaller(schedule, access.visibility));
      }
      return visible;
    },
  },

  get: {
    kind: 'read',
    op: 'execution.automation.get',
    families: ['workspace'],
    validateInput: (payload: unknown): GetSchedulePayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(payload, 'execution.automation.get');
      return {
        workspaceId,
        caller,
        id: assertNonEmptyString(raw.id, 'id'),
      };
    },
    bindSubject: (p: GetSchedulePayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: GetSchedulePayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): VisibleSchedule | null => value as VisibleSchedule | null,
    handler: (ctx, p: GetSchedulePayload): VisibleSchedule | null => {
      const row = ctx.tx.get<ScheduleRow>(
        `${SELECT_SCHEDULE} WHERE id = ? AND workspace_id = ?`,
        p.id,
        p.workspaceId
      );
      if (!row) return null;
      const access = classifierOfScheduleThreads(
        ctx.tx,
        p.workspaceId,
        p.caller
      )(row.threadId, row.responsibleUserId);
      if (access.visibility === 'denied') throw unknownSchedule();
      const schedule = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
      return projectScheduleForCaller(schedule, access.visibility);
    },
  },

  wake: {
    kind: 'read',
    op: 'execution.automation.wake',
    families: ['workspace'],
    validateInput: (payload: unknown): WorkspaceScopedPayload => {
      const { workspaceId, caller } = parseWorkspaceScope(payload, 'execution.automation.wake');
      return { workspaceId, caller };
    },
    bindSubject: (p: WorkspaceScopedPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: WorkspaceScopedPayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): { readonly at: number | null } =>
      value as { readonly at: number | null },
    handler: (ctx, p: WorkspaceScopedPayload): { readonly at: number | null } => {
      const nextDue =
        ctx.tx.get<{ readonly at: number | null }>(
          `SELECT MIN(next_scheduled_at) AS at
         FROM recurring_schedules
         WHERE workspace_id = ? AND status = 'active' AND next_scheduled_at IS NOT NULL`,
          p.workspaceId
        )?.at ?? null;
      const unsettled =
        ctx.tx.get<{ readonly at: number | null }>(
          `SELECT MIN(scheduled_at) AS at
         FROM recurring_occurrences
         WHERE outcome IS NULL AND kind <> 'range'`
        )?.at ?? null;
      if (nextDue === null) return { at: unsettled };
      if (unsettled === null) return { at: nextDue };
      return { at: Math.min(nextDue, unsettled) };
    },
  },

  history: {
    kind: 'read',
    op: 'execution.automation.history',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): HistoryPayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.history'
      );
      const limit = raw.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 128) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'history-limit',
          stage: 'validate',
        });
      }
      const { before } = raw;
      if (before !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before))) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'history-before',
          stage: 'validate',
        });
      }
      return {
        workspaceId,
        caller,
        id: assertNonEmptyString(raw.id, 'id'),
        limit,
        ...(before === undefined ? {} : { before }),
      };
    },
    bindSubject: (p: HistoryPayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: HistoryPayload) => authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (
      value: unknown
    ): { readonly items: AutomationHistoryEntry[]; readonly nextBefore: string | null } =>
      value as { readonly items: AutomationHistoryEntry[]; readonly nextBefore: string | null },
    handler: (
      ctx,
      p: HistoryPayload
    ): { readonly items: AutomationHistoryEntry[]; readonly nextBefore: string | null } => {
      const mayRead = readerOfScheduleThreads(ctx.tx, p.workspaceId, p.caller);
      const schedule = readScheduleRow(ctx.tx, p.workspaceId, p.id, mayRead);
      if (!schedule) {
        throw new StorageOperationRefusalError('automation_not_found', {
          owner: 'Execution',
          check: 'history-schedule',
          stage: 'execute',
        });
      }
      // A schedule can move to another Thread. Each entry stays with the Thread that it was for.
      const page: HistoryRow[] = [];
      let nextBefore: string | null = null;
      let position = { at: p.before ?? Number.MAX_SAFE_INTEGER, id: '' };
      for (;;) {
        const rows = ctx.tx.all<HistoryRow>(
          `SELECT id, kind, scheduled_at, schema_version AS schemaVersion, record_json,
             CASE WHEN json_valid(record_json)
               THEN json_extract(record_json, '$.snapshot.threadId') END AS threadId
           FROM recurring_occurrences
           WHERE schedule_id = ? AND (scheduled_at, id) < (?, ?)
           ORDER BY scheduled_at DESC, id DESC
           LIMIT ${HISTORY_STEP}`,
          p.id,
          position.at,
          position.id
        );
        for (const row of rows) {
          if (!mayRead(row.threadId, schedule.responsibleUserId)) continue;
          const tail = page.at(-1);
          // The next page starts before an instant, so entries of one instant stay on one page.
          if (tail && page.length >= p.limit && tail.scheduled_at !== row.scheduled_at) {
            nextBefore = new Date(tail.scheduled_at).toISOString();
            break;
          }
          page.push(row);
        }
        const last = rows.at(-1);
        if (nextBefore || !last || rows.length < HISTORY_STEP) break;
        position = { at: last.scheduled_at, id: last.id };
      }
      const items: AutomationHistoryEntry[] = page.map((row) => {
        if (row.kind === 'range') {
          const record = readRetainedV1(row, () =>
            ExpiredOccurrenceRangeSchema.parse(JSON.parse(row.record_json))
          );
          return { kind: 'expired-range', record };
        }
        const record = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
        const evaluated = evaluateStoredOccurrenceInTx(ctx.tx, ctx.coreTx!, p.workspaceId, record);
        const matchedReservation =
          evaluated.reservation &&
          !evaluated.reservationAmbiguous &&
          matchesOccurrence(record, evaluated.reservation)
            ? evaluated.reservation
            : null;
        return {
          kind: 'occurrence',
          record,
          turnPublished: evaluated.turn !== null,
          reservation: matchedReservation,
          decision: evaluated.decision,
        };
      });
      return { items, nextBefore };
    },
  },

  findOccurrence: {
    kind: 'read',
    op: 'execution.automation.find-occurrence',
    families: ['workspace'],
    validateInput: (payload: unknown): FindOccurrencePayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.find-occurrence'
      );
      const keyObj = assertObject(raw.key, 'key');
      const key =
        typeof keyObj.queueEntryId === 'string' && keyObj.queueEntryId.length > 0
          ? { queueEntryId: keyObj.queueEntryId }
          : {
              scheduleId: assertNonEmptyString(keyObj.scheduleId, 'key.scheduleId'),
              eventKey: assertNonEmptyString(keyObj.eventKey, 'key.eventKey'),
            };
      return { workspaceId, caller, key };
    },
    bindSubject: (p: FindOccurrencePayload) => `workspace:${p.workspaceId}`,
    authorize: (ctx, p: FindOccurrencePayload) =>
      authorizeWorkspaceCaller(ctx, p.workspaceId, p.caller),
    validateOutput: (value: unknown): RecurringOccurrence | null =>
      value as RecurringOccurrence | null,
    handler: (ctx, p: FindOccurrencePayload): RecurringOccurrence | null =>
      readOccurrenceByKey(ctx.tx, p.workspaceId, p.key),
  },

  define: {
    kind: 'write',
    op: 'execution.automation.define',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): DefineSchedulePayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.define'
      );
      assertAllowedKeys(raw, DEFINE_ENVELOPE_KEYS, 'define-envelope-keys');
      const mutObj = assertObject(raw.mutation, 'mutation');
      const action = mutObj.action;
      let mutation: AutomationDefinitionMutation;
      if (action === 'create') {
        assertAllowedKeys(mutObj, DEFINE_MUTATION_WITH_INPUT_KEYS, 'mutation-create-keys');
        mutation = {
          action: 'create',
          id: assertNonEmptyString(mutObj.id, 'mutation.id'),
          input: CreateAutomationRequestSchema.strict().parse(mutObj.input),
        };
      } else if (action === 'update') {
        assertAllowedKeys(mutObj, DEFINE_MUTATION_WITH_INPUT_KEYS, 'mutation-update-keys');
        mutation = {
          action: 'update',
          id: assertNonEmptyString(mutObj.id, 'mutation.id'),
          input: UpdateAutomationRequestSchema.strict().parse(mutObj.input),
        };
      } else if (action === 'delete') {
        assertAllowedKeys(mutObj, DEFINE_DELETE_MUTATION_KEYS, 'mutation-delete-keys');
        mutation = {
          action: 'delete',
          id: assertNonEmptyString(mutObj.id, 'mutation.id'),
        };
      } else {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'mutation-action',
          stage: 'validate',
        });
      }
      let authentication: AuditEvent['authentication'] | undefined;
      if (raw.authentication !== undefined) {
        const authObj = assertObject(raw.authentication, 'authentication');
        for (const key of Reflect.ownKeys(authObj)) {
          if (typeof key !== 'string' || FORBIDDEN_AUTH_METADATA_KEYS.has(key)) {
            throw new StorageOperationRefusalError('invalid_request', {
              owner: 'Execution',
              check: 'authentication-keys',
              stage: 'validate',
            });
          }
        }
        authentication = authObj as AuditEvent['authentication'];
      }
      let credential: Actor | undefined;
      if (raw.credential !== undefined) {
        const parsed = ControlCoreSharingActorSchema.safeParse(raw.credential);
        if (!parsed.success || caller.kind !== 'user' || parsed.data.userId !== caller.userId) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'credential-caller',
            stage: 'validate',
          });
        }
        credential = presentControlFacts(parsed.data);
      }
      return {
        workspaceId,
        caller,
        timestamp: assertNonEmptyString(raw.timestamp, 'timestamp'),
        mutation,
        ...(authentication ? { authentication } : {}),
        ...(credential ? { credential } : {}),
      };
    },
    bindSubject: (p: DefineSchedulePayload) => `workspace:${p.workspaceId}`,
    authorize: (
      ctx,
      p: DefineSchedulePayload
    ): StorageAuthorityDecision<AuthorizedScheduleWriter> => {
      if (p.caller.kind !== 'user') {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!isCanonicalUserActiveInTx(ctx.coreTx!, p.caller.userId)) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const now = new Date();
      if (
        (p.credential && !isCredentialUsableInTx(ctx.coreTx!, p.credential, now)) ||
        (p.caller.isDeploymentAdministrator &&
          (!p.credential || !isCurrentDeploymentAdministratorInTx(ctx.coreTx!, p.credential, now)))
      ) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const isActiveMember =
        readActiveMemberRevision(ctx.tx, p.workspaceId, p.caller.userId) !== null;
      if (
        !isActiveMember &&
        !(p.caller.isDeploymentAdministrator && p.mutation.action !== 'create')
      ) {
        return { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true, grant: { ...p.caller, isActiveMember } };
    },
    validateOutput: (value: unknown): VisibleSchedule | null => value as VisibleSchedule | null,
    answer: {
      requested: (_ctx, p: DefineSchedulePayload) => p.mutation.id,
      key: (schedule: VisibleSchedule | null) => schedule?.id ?? null,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      p: DefineSchedulePayload,
      grant: AuthorizedScheduleWriter
    ): VisibleSchedule | null => defineScheduleInTx(ctx.tx, p, grant),
  },

  scan: {
    kind: 'write',
    op: 'execution.automation.scan',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): ScanPayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.scan'
      );
      assertAllowedKeys(raw, SCAN_ENVELOPE_KEYS, 'scan-envelope-keys');
      const generation = raw.generation;
      if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'scan-generation',
          stage: 'validate',
        });
      }
      let after: ScanPayload['after'];
      if (raw.after !== undefined) {
        const afterObj = assertObject(raw.after, 'after');
        if (typeof afterObj.at !== 'number' || !Number.isSafeInteger(afterObj.at)) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'after.at',
            stage: 'validate',
          });
        }
        after = { at: afterObj.at, id: assertNonEmptyString(afterObj.id, 'after.id') };
      }
      return {
        workspaceId,
        caller,
        generation,
        timestamp: assertNonEmptyString(raw.timestamp, 'timestamp'),
        after,
      };
    },
    bindSubject: (p: ScanPayload) => `workspace:${p.workspaceId}`,
    authorize: (_ctx, p: ScanPayload) => authorizeCoreOnly(p.caller),
    validateOutput: (
      value: unknown
    ): {
      readonly occurrences: RecurringOccurrence[];
      readonly next: { readonly at: number; readonly id: string } | null;
    } =>
      value as {
        readonly occurrences: RecurringOccurrence[];
        readonly next: { readonly at: number; readonly id: string } | null;
      },
    answer: {
      // A scan answers for its Workspace with every occurrence that became due there.
      requested: (_ctx, p: ScanPayload) => p.workspaceId,
      key: (page: { readonly occurrences: readonly RecurringOccurrence[] }, p: ScanPayload) =>
        page.occurrences.every((entry) => entry.workspaceId === p.workspaceId)
          ? p.workspaceId
          : null,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: ScanPayload) => scanWorkspaceSchedulesInTx(ctx.tx, ctx.coreTx!, p),
  },

  event: {
    kind: 'write',
    op: 'execution.automation.event',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): RecordEventPayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.event'
      );
      assertAllowedKeys(raw, EVENT_ENVELOPE_KEYS, 'event-envelope-keys');
      const generation = raw.generation;
      if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'event-generation',
          stage: 'validate',
        });
      }
      return {
        workspaceId,
        caller,
        generation,
        scheduleId: assertNonEmptyString(raw.scheduleId, 'scheduleId'),
        eventKey: assertNonEmptyString(raw.eventKey, 'eventKey'),
        sourceTurnId: assertNonEmptyString(raw.sourceTurnId, 'sourceTurnId'),
        queueEntryId: assertNonEmptyString(raw.queueEntryId, 'queueEntryId'),
        threadId: assertNonEmptyString(raw.threadId, 'threadId'),
        prompt: assertNonEmptyString(raw.prompt, 'prompt'),
        timestamp: assertNonEmptyString(raw.timestamp, 'timestamp'),
      };
    },
    bindSubject: (p: RecordEventPayload) => `workspace:${p.workspaceId}`,
    authorize: (_ctx, p: RecordEventPayload) => authorizeCoreOnly(p.caller),
    validateOutput: (value: unknown): RecurringOccurrence => value as RecurringOccurrence,
    answer: {
      requested: (_ctx, p: RecordEventPayload) => JSON.stringify([p.scheduleId, p.eventKey]),
      key: ({ scheduleId, source }: RecurringOccurrence) =>
        source.kind === 'event' ? JSON.stringify([scheduleId, source.eventKey]) : null,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: RecordEventPayload): RecurringOccurrence =>
      recordEventOccurrenceInTx(ctx.tx, ctx.coreTx!, p),
  },

  recordRefusal: {
    kind: 'write',
    op: 'execution.automation.record-refusal',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): RecordRefusalPayload => {
      const { workspaceId, caller, raw } = parseWorkspaceScope(
        payload,
        'execution.automation.record-refusal'
      );
      assertAllowedKeys(raw, REFUSAL_ENVELOPE_KEYS, 'refusal-envelope-keys');
      let check: RefusalCheckMode | undefined;
      if (raw.check !== undefined) {
        const checkStr = assertNonEmptyString(raw.check, 'check') as RefusalCheckMode;
        if (!VALID_REFUSAL_CHECKS.has(checkStr)) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'refusal-check',
            stage: 'validate',
          });
        }
        check = checkStr;
      }
      return {
        workspaceId,
        caller,
        queueEntryId: assertNonEmptyString(raw.queueEntryId, 'queueEntryId'),
        ...(check !== undefined ? { check } : {}),
      };
    },
    bindSubject: (p: RecordRefusalPayload) => `workspace:${p.workspaceId}`,
    authorize: (_ctx, p: RecordRefusalPayload) => authorizeCoreOnly(p.caller),
    validateOutput: (value: unknown): RecurringOccurrence => value as RecurringOccurrence,
    answer: {
      requested: (_ctx, p: RecordRefusalPayload) => p.queueEntryId,
      key: (occurrence: RecurringOccurrence) => occurrence.queueEntryId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: RecordRefusalPayload): RecurringOccurrence =>
      recordOccurrenceRefusalInTx(ctx.tx, ctx.coreTx!, p, ctx.now),
  },
});

/** Sealed operation tokens for Automation storage. */
export const automationStorageOps = automationStorageOperations.ops;
